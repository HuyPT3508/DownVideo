const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');

const PORT = 3000;
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');

// Ensure downloads directory exists
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

// In-memory store for active downloads
const activeDownloads = new Map();

// Helper to format bytes
function formatBytes(bytes) {
  if (isNaN(bytes) || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Helper to spawn and wait for FFmpeg process, parsing progress for ETA
function runFfmpeg(args, state) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', args);
    state.ffmpegProcess = ffmpeg;

    // Parse FFmpeg progress from stderr
    ffmpeg.stderr.on('data', data => {
      const output = data.toString();
      
      // Look for time=HH:MM:SS.xx and speed=xx
      const timeMatch = output.match(/time=(\d{2}):(\d{2}):(\d{2})\.(\d{2})/);
      const speedMatch = output.match(/speed=\s*([0-9.]+)x/);
      
      if (timeMatch && state.totalDuration) {
        const hours = parseInt(timeMatch[1], 10);
        const minutes = parseInt(timeMatch[2], 10);
        const seconds = parseInt(timeMatch[3], 10);
        const ffmpegSeconds = hours * 3600 + minutes * 60 + seconds;
        
        state.ffmpegProgress = Math.min(100, Math.round((ffmpegSeconds / state.totalDuration) * 100));
        
        if (speedMatch) {
          const speed = parseFloat(speedMatch[1]);
          state.speed = `${speed.toFixed(2)}x (Encode)`;
          
          if (speed > 0) {
            const etaSecs = Math.max(0, (state.totalDuration - ffmpegSeconds) / speed);
            const etaHrs = Math.floor(etaSecs / 3600).toString().padStart(2, '0');
            const etaMins = Math.floor((etaSecs % 3600) / 60).toString().padStart(2, '0');
            const etaS = Math.floor(etaSecs % 60).toString().padStart(2, '0');
            state.eta = `${etaHrs}:${etaMins}:${etaS}`;
          } else {
            state.eta = 'Calculating...';
          }
        } else {
          state.eta = 'Calculating...';
        }
        
        notifyListeners(state);
      }
    });

    ffmpeg.on('close', code => {
      state.ffmpegProcess = null;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`FFmpeg failed with exit code ${code}`));
      }
    });
  });
}

// Helper to get playlist info (URLs and total duration)
async function getPlaylistInfo(m3u8Url, headers) {
  try {
    const res = await fetch(m3u8Url, { headers });
    if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
    const text = await res.text();
    
    // Check if it's a master playlist
    if (text.includes('#EXT-X-STREAM-INF')) {
      const lines = text.split('\n');
      const streams = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF')) {
          // Parse BANDWIDTH
          const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
          const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;

          // Parse RESOLUTION
          const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
          const width = resMatch ? parseInt(resMatch[1], 10) : 0;
          const height = resMatch ? parseInt(resMatch[2], 10) : 0;

          // Find the next non-comment line which is the URL
          let subUrl = '';
          for (let j = i + 1; j < lines.length; j++) {
            const nextLine = lines[j].trim();
            if (nextLine && !nextLine.startsWith('#')) {
              subUrl = nextLine;
              break;
            }
          }

          if (subUrl) {
            streams.push({
              url: subUrl,
              bandwidth,
              width,
              height
            });
          }
        }
      }

      if (streams.length > 0) {
        // Sort by bandwidth descending, then height/width descending
        streams.sort((a, b) => {
          if (b.bandwidth !== a.bandwidth) return b.bandwidth - a.bandwidth;
          return (b.width * b.height) - (a.width * a.height);
        });

        const bestStreamUrl = new URL(streams[0].url, m3u8Url).href;
        console.log(`[Master Playlist] Selected highest quality stream: BW=${streams[0].bandwidth}, Res=${streams[0].width}x${streams[0].height}, URL=${bestStreamUrl}`);
        return getPlaylistInfo(bestStreamUrl, headers);
      }
    }
    
    // Parse media playlist
    const lines = text.split('\n');
    const segments = [];
    let totalDuration = 0;
    
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXTINF:')) {
        const match = line.match(/#EXTINF:([0-9.]+)/);
        const duration = match ? parseFloat(match[1]) : 0;
        totalDuration += duration;
        
        // The next non-empty line contains the URL
        let urlLine = '';
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j].trim();
          if (nextLine && !nextLine.startsWith('#')) {
            urlLine = nextLine;
            break;
          }
        }
        
        if (urlLine) {
          const resolvedSegmentUrl = new URL(urlLine, m3u8Url).href;
          segments.push({
            url: resolvedSegmentUrl,
            duration
          });
        }
      }
    }
    
    return { segments, totalDuration };
  } catch (e) {
    console.error('Error fetching playlist info:', e);
    throw e;
  }
}

// Serve static files
function serveStaticFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`500 Internal Server Error: ${err.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content, 'utf-8');
    }
  });
}

// Parse request body
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(e);
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // --- API Endpoints ---

  // POST /api/download - Start a new download
  if (pathname === '/api/download' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { url, referer, filename, cleanAds, resolution, codec } = body;

      if (!url) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'm3u8 URL is required' }));
        return;
      }

      const safeFilename = (filename || `video_${Date.now()}`).replace(/[^a-zA-Z0-9.\-_]/g, '_');
      const finalFilename = safeFilename.endsWith('.mp4') ? safeFilename : `${safeFilename}.mp4`;
      const outputPath = path.join(DOWNLOADS_DIR, finalFilename);

      const downloadId = `dl_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

      // Initialize download state
      const state = {
        id: downloadId,
        url,
        referer: referer || '',
        filename: finalFilename,
        outputPath,
        progress: 0,
        speed: '0 KB/s',
        size: '0 B',
        elapsedTime: '00:00:00',
        status: 'initializing',
        error: null,
        listeners: new Set(),
        abortController: new AbortController(),
        ffmpegProcess: null,
        bytesDownloaded: 0,
        startTime: Date.now(),
        cleanAds: !!cleanAds,
        resolution: resolution || 'original',
        codec: codec || 'h264',
        eta: '--:--:--',
        totalDuration: 0,
        ffmpegProgress: 0
      };

      activeDownloads.set(downloadId, state);

      // Start the multi-threaded download process in the background
      startParallelDownload(downloadId);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ downloadId, filename: finalFilename }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to process request: ' + err.message }));
    }
    return;
  }

  // GET /api/progress - SSE connection to monitor progress
  if (pathname === '/api/progress' && req.method === 'GET') {
    const id = parsedUrl.searchParams.get('id');
    const state = activeDownloads.get(id);

    if (!state) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Download session not found' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });

    const sendState = () => {
      let progress = state.progress;
      if (state.status === 'analyzing' && state.resolution !== 'original') {
        progress = state.ffmpegProgress || 0;
      }

      const data = {
        id: state.id,
        filename: state.filename,
        progress: progress,
        speed: state.speed,
        size: state.size,
        elapsedTime: state.elapsedTime,
        status: state.status,
        error: state.error,
        eta: state.eta || '--:--:--'
      };
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    sendState();

    const listener = () => {
      sendState();
    };

    state.listeners.add(listener);

    req.on('close', () => {
      state.listeners.delete(listener);
    });
    return;
  }

  // POST /api/cancel - Cancel active download
  if (pathname === '/api/cancel' && req.method === 'POST') {
    try {
      const body = await parseJsonBody(req);
      const { id } = body;
      const state = activeDownloads.get(id);

      if (!state) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Download not found' }));
        return;
      }

      state.status = 'cancelled';
      
      // Abort fetches
      if (state.abortController) {
        state.abortController.abort();
      }
      
      // Kill ffmpeg if merging
      if (state.ffmpegProcess) {
        state.ffmpegProcess.kill('SIGKILL');
      }

      notifyListeners(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Failed to cancel download: ' + err.message }));
    }
    return;
  }

  // --- Serve Static Assets ---
  if (pathname === '/' || pathname === '/index.html') {
    serveStaticFile(res, path.join(__dirname, 'public', 'index.html'), 'text/html');
  } else if (pathname === '/style.css') {
    serveStaticFile(res, path.join(__dirname, 'public', 'style.css'), 'text/css');
  } else if (pathname === '/app.js') {
    serveStaticFile(res, path.join(__dirname, 'public', 'app.js'), 'application/javascript');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
  }
});

function notifyListeners(state) {
  for (const listener of state.listeners) {
    listener();
  }
}

// Download a single segment with retry logic
async function downloadSegment(url, outputPath, headers, signal, state, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (signal.aborted) throw new Error('Aborted');
    try {
      const res = await fetch(url, { headers, signal });
      if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
      
      const fileStream = fs.createWriteStream(outputPath);
      const reader = res.body.getReader();
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted) {
          fileStream.close();
          throw new Error('Aborted');
        }
        fileStream.write(Buffer.from(value));
        state.bytesDownloaded += value.length;
      }
      
      fileStream.end();
      return; // Success
    } catch (err) {
      if (err.name === 'AbortError' || signal.aborted) throw new Error('Aborted');
      console.warn(`[Attempt ${attempt}/${retries}] Failed to download segment: ${url}. Error: ${err.message}`);
      if (attempt === retries) throw err;
      // Exponential backoff before retry
      await new Promise(r => setTimeout(r, attempt * 1000));
    }
  }
}

async function startParallelDownload(id) {
  const state = activeDownloads.get(id);
  if (!state) return;

  const tempDir = path.join(DOWNLOADS_DIR, `temp_${id}`);
  
  // Custom headers
  const defaultUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const headers = { 'User-Agent': defaultUserAgent };
  if (state.referer) {
    headers['Referer'] = state.referer;
  }

  // Shared downloader variables accessible by stats interval timer
  let downloadedSegmentsCount = 0;
  let segments = [];

  // Timer to calculate real-time stats
  let lastBytes = 0;
  const statsTimer = setInterval(() => {
    if (state.status !== 'downloading') return;
    
    // Format elapsed time
    const diffMs = Date.now() - state.startTime;
    const secs = Math.floor(diffMs / 1000);
    const hrs = Math.floor(secs / 3600).toString().padStart(2, '0');
    const mins = Math.floor((secs % 3600) / 60).toString().padStart(2, '0');
    const displaySecs = (secs % 60).toString().padStart(2, '0');
    state.elapsedTime = `${hrs}:${mins}:${displaySecs}`;

    // Speed calculation
    const currentBytes = state.bytesDownloaded;
    const speed = currentBytes - lastBytes;
    lastBytes = currentBytes;
    
    state.speed = formatBytes(speed) + '/s';
    state.size = formatBytes(currentBytes);

    // Segment-based ETA calculation during download
    if (downloadedSegmentsCount > 0 && segments.length > 0) {
      const elapsedMs = Date.now() - state.startTime;
      const timePerSeg = elapsedMs / downloadedSegmentsCount;
      const remainingSegs = segments.length - downloadedSegmentsCount;
      const etaSecs = Math.max(0, (remainingSegs * timePerSeg) / 1000);
      
      const etaHrs = Math.floor(etaSecs / 3600).toString().padStart(2, '0');
      const etaMins = Math.floor((etaSecs % 3600) / 60).toString().padStart(2, '0');
      const etaS = Math.floor(etaSecs % 60).toString().padStart(2, '0');
      state.eta = `${etaHrs}:${etaMins}:${etaS}`;
    } else {
      state.eta = 'Calculating...';
    }

    notifyListeners(state);
  }, 1000);

  try {
    state.status = 'analyzing';
    notifyListeners(state);

    // 1. Fetch and Parse m3u8
    let playlistInfo = await getPlaylistInfo(state.url, headers);
    segments = playlistInfo.segments;
    state.totalDuration = playlistInfo.totalDuration;
    
    if (segments.length === 0) {
      throw new Error('Playlist contains no video segments.');
    }

    // Filter ad segments if requested
    if (state.cleanAds) {
      const adPatterns = [
        /convertv/i,
        /\/v8\//i,
        /\/ads?\//i,
        /advert/i,
        /1xbet/i,
        /bet88/i
      ];
      const filteredSegments = [];
      let newTotalDuration = 0;
      for (const seg of segments) {
        const isAd = adPatterns.some(pat => pat.test(seg.url));
        if (isAd) {
          console.log(`Skipped ad segment: ${seg.url} (duration: ${seg.duration}s)`);
        } else {
          filteredSegments.push(seg);
          newTotalDuration += seg.duration;
        }
      }
      segments = filteredSegments;
      totalDuration = newTotalDuration;
    }

    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    state.status = 'downloading';
    notifyListeners(state);

    // 2. Concurrency Queue
    const concurrencyLimit = 8; // Download 8 segments in parallel
    let activeWorkers = 0;
    let nextIndex = 0;
    downloadedSegmentsCount = 0;
    
    const taskPromise = new Promise((resolve, reject) => {
      const startNextTask = () => {
        if (state.status === 'cancelled') {
          reject(new Error('Aborted'));
          return;
        }

        if (nextIndex >= segments.length) {
          if (activeWorkers === 0) {
            resolve();
          }
          return;
        }

        const currentIndex = nextIndex++;
        const segment = segments[currentIndex];
        const segmentFilename = `segment_${currentIndex.toString().padStart(6, '0')}.ts`;
        const segmentPath = path.join(tempDir, segmentFilename);

        activeWorkers++;
        
        downloadSegment(segment.url, segmentPath, headers, state.abortController.signal, state)
          .then(() => {
            activeWorkers--;
            downloadedSegmentsCount++;
            state.progress = Math.min(99, Math.round((downloadedSegmentsCount / segments.length) * 100));
            notifyListeners(state);
            
            // Spawn next
            startNextTask();
          })
          .catch(err => {
            activeWorkers--;
            reject(err);
          });
      };

      // Start initial batch of workers
      for (let i = 0; i < Math.min(concurrencyLimit, segments.length); i++) {
        startNextTask();
      }
    });

    await taskPromise;

    // 3. Merging Segments using Streaming Binary Concatenation
    state.status = 'analyzing'; // Show "analyzing" state during merge
    notifyListeners(state);
    
    console.log('Merging HLS segments by binary concatenation...');
    const combinedTsPath = path.join(tempDir, 'combined.ts');
    const combinedStream = fs.createWriteStream(combinedTsPath);

    for (let i = 0; i < segments.length; i++) {
      if (state.status === 'cancelled') {
        combinedStream.end();
        throw new Error('Aborted');
      }
      const segmentPath = path.join(tempDir, `segment_${i.toString().padStart(6, '0')}.ts`);
      await new Promise((resolve, reject) => {
        const readStream = fs.createReadStream(segmentPath);
        readStream.pipe(combinedStream, { end: false });
        readStream.on('end', resolve);
        readStream.on('error', reject);
      });
    }
    combinedStream.end();

    // Wait for the combined stream to write everything to disk
    await new Promise((resolve) => {
      combinedStream.on('finish', resolve);
    });

    // Convert the unified TS to MP4 with optional upscaling and hardware acceleration
    if (state.resolution === '2k' || state.resolution === '4k') {
      const targetScaleCpu = state.resolution === '2k' ? 'scale=2560:-2' : 'scale=3840:-2';
      const targetScaleCuda = state.resolution === '2k' ? 'scale_cuda=2560:-2' : 'scale_cuda=3840:-2';
      
      // Map codec selection to GPU encoders and CPU encoders
      let gpuEncoder = 'h264_nvenc';
      let cpuEncoder = 'libx264';
      
      if (state.codec === 'hevc') {
        gpuEncoder = 'hevc_nvenc';
        cpuEncoder = 'libx265';
      } else if (state.codec === 'av1') {
        gpuEncoder = 'av1_nvenc';
        cpuEncoder = 'libx264'; // Fallback to x264 for CPU safety (libsvtav1 is too slow on cpu for film)
      }

      // Stage 1: Full GPU pipeline (CUDA decoding, CUDA scaling, NVENC encoding)
      const cudaFullArgs = [
        '-y',
        '-hwaccel', 'cuda',
        '-hwaccel_output_format', 'cuda',
        '-i', combinedTsPath,
        '-vf', targetScaleCuda,
        '-c:v', gpuEncoder,
        '-preset', 'fast',
        '-cq', '20',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        state.outputPath
      ];

      console.log(`[Stage 1] Upscaling to ${state.resolution.toUpperCase()} (${state.codec.toUpperCase()}) using full GPU pipeline (CUDA decode + CUDA scale + NVENC encode)...`);
      try {
        await runFfmpeg(cudaFullArgs, state);
        console.log('Full GPU pipeline conversion succeeded!');
      } catch (err) {
        if (state.status === 'cancelled') {
          throw new Error('Aborted');
        }
        console.warn(`[Stage 1] Full GPU pipeline failed: ${err.message}. Trying Stage 2...`);

        // Stage 2: Partial GPU pipeline (CPU decoding/scaling, NVENC encoding)
        const nvencArgs = [
          '-y',
          '-i', combinedTsPath,
          '-vf', targetScaleCpu,
          '-c:v', gpuEncoder,
          '-preset', 'fast',
          '-cq', '20',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          state.outputPath
        ];

        console.log(`[Stage 2] Upscaling to ${state.resolution.toUpperCase()} (${state.codec.toUpperCase()}) using partial GPU pipeline (CPU scale + NVENC encode)...`);
        try {
          await runFfmpeg(nvencArgs, state);
          console.log('Partial GPU pipeline conversion succeeded!');
        } catch (err2) {
          if (state.status === 'cancelled') {
            throw new Error('Aborted');
          }
          console.warn(`[Stage 2] Partial GPU pipeline failed: ${err2.message}. Falling back to CPU...`);

          // Stage 3: Full CPU pipeline (safe CPU thread limits)
          const cpuArgs = [
            '-y',
            '-i', combinedTsPath,
            '-vf', targetScaleCpu,
            '-c:v', cpuEncoder,
            '-preset', 'fast',
            '-crf', '20',
            '-threads', '8', // Limit threads to avoid overheating the i9-9900K
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac',
            state.outputPath
          ];

          console.log(`[Stage 3] Upscaling to ${state.resolution.toUpperCase()} (${state.codec.toUpperCase()}) using CPU only (${cpuEncoder}, limited to 8 threads)...`);
          await runFfmpeg(cpuArgs, state);
          console.log('CPU fallback conversion succeeded!');
        }
      }
    } else {
      console.log('Converting unified TS to MP4 with FFmpeg (no re-encoding, direct stream copy)...');
      const ffmpegArgs = [
        '-y',
        '-i', combinedTsPath,
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        state.outputPath
      ];
      await runFfmpeg(ffmpegArgs, state);
      console.log('Direct stream copy succeeded!');
    }

    // Cleanup temp files
    clearInterval(statsTimer);
    fs.rmSync(tempDir, { recursive: true, force: true });

    state.progress = 100;
    state.status = 'completed';
    notifyListeners(state);
    console.log(`Download completed successfully: ${state.filename}`);

  } catch (err) {
    clearInterval(statsTimer);
    
    // Clean up temp files if they exist
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (e) {}

    if (state.status === 'cancelled') {
      // Clean up final file if partial
      try {
        if (fs.existsSync(state.outputPath)) {
          fs.unlinkSync(state.outputPath);
        }
      } catch (e) {}
      console.log('Download was cancelled by user.');
    } else {
      state.status = 'failed';
      state.error = err.message || 'Unknown download error';
      notifyListeners(state);
      console.error(`Download failed: ${err.message}`);
    }
  }
}

server.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});
