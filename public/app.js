document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('download-form');
  const streamUrlInput = document.getElementById('stream-url');
  const refererUrlInput = document.getElementById('referer-url');
  const filenameInput = document.getElementById('filename');
  const resolutionSelect = document.getElementById('resolution-select');
  const upscaleWarning = document.getElementById('upscale-warning');
  const codecSelect = document.getElementById('codec-select');
  const codecGroup = document.getElementById('codec-group');
  const submitBtn = document.getElementById('submit-btn');

  const progressCard = document.getElementById('progress-card');
  const statusBadge = document.getElementById('status-badge');
  const progressBar = document.getElementById('progress-bar');
  const progressPercentage = document.getElementById('progress-percentage');
  const downloadSpeed = document.getElementById('download-speed');
  const statTime = document.getElementById('stat-time');
  const statSize = document.getElementById('stat-size');
  const statEta = document.getElementById('stat-eta');
  const outputFilename = document.getElementById('output-filename');
  const errorMessage = document.getElementById('error-message');

  const cancelBtn = document.getElementById('cancel-btn');
  const resetBtn = document.getElementById('reset-btn');

  let currentDownloadId = null;
  let eventSource = null;

  // Pre-fill Referer if stream URL is typed/pasted
  streamUrlInput.addEventListener('input', () => {
    const streamUrl = streamUrlInput.value.trim();
    if (streamUrl) {
      try {
        const urlObj = new URL(streamUrl);
        // Try to guess a good referer if empty
        if (!refererUrlInput.value.trim()) {
          refererUrlInput.value = urlObj.origin + '/';
        }
      } catch (e) {
        // Invalid URL, user is still typing
      }
    }
  });

  // Handle resolution change to show warning
  resolutionSelect.addEventListener('change', () => {
    if (resolutionSelect.value !== 'original') {
      upscaleWarning.classList.remove('hidden');
      codecGroup.classList.remove('hidden');
    } else {
      upscaleWarning.classList.add('hidden');
      codecGroup.classList.add('hidden');
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();

    const url = streamUrlInput.value.trim();
    const referer = refererUrlInput.value.trim();
    const filename = filenameInput.value.trim();
    const cleanAds = document.getElementById('clean-ads').checked;
    const resolution = resolutionSelect.value;
    const codec = codecSelect.value;

    if (!url) {
      alert('Vui lòng nhập đường dẫn M3U8.');
      return;
    }

    try {
      // Disable UI controls
      setFormDisabled(true);
      errorMessage.classList.add('hidden');
      progressCard.classList.remove('hidden');
      
      // Update initial status
      updateStatusUI({
        status: 'initializing',
        progress: 0,
        speed: '0x',
        elapsedTime: '00:00:00',
        size: '0 B',
        eta: '--:--:--',
        filename: filename ? (filename.endsWith('.mp4') ? filename : filename + '.mp4') : 'video.mp4'
      });

      // Call API to start download
      const response = await fetch('/api/download', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ url, referer, filename, cleanAds, resolution, codec })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Có lỗi xảy ra khi bắt đầu tải.');
      }

      currentDownloadId = data.downloadId;
      startProgressStream(currentDownloadId);

    } catch (err) {
      showError(err.message);
      setFormDisabled(false);
    }
  });

  cancelBtn.addEventListener('click', async () => {
    if (!currentDownloadId) return;

    cancelBtn.disabled = true;
    cancelBtn.textContent = 'Đang dừng...';

    try {
      const response = await fetch('/api/cancel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id: currentDownloadId })
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Không thể hủy tải xuống.');
      }

      closeEventSource();
    } catch (err) {
      alert(err.message);
    } finally {
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Hủy tải xuống';
    }
  });

  resetBtn.addEventListener('click', () => {
    // Reset status card
    progressCard.classList.add('hidden');
    resetBtn.classList.add('hidden');
    cancelBtn.classList.remove('hidden');
    errorMessage.classList.add('hidden');
    
    // Enable Form
    setFormDisabled(false);
    
    // Clear inputs except referer (handy to keep)
    streamUrlInput.value = '';
    filenameInput.value = '';
    currentDownloadId = null;
  });

  function startProgressStream(id) {
    closeEventSource();

    eventSource = new EventSource(`/api/progress?id=${id}`);

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        updateStatusUI(data);

        if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') {
          closeEventSource();
          handleDownloadEnd(data.status);
        }
      } catch (err) {
        console.error('Error parsing progress data:', err);
      }
    };

    eventSource.onerror = (err) => {
      console.error('SSE Error:', err);
      closeEventSource();
      showError('Mất kết nối với máy chủ tải xuống.');
      handleDownloadEnd('failed');
    };
  }

  function closeEventSource() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  function setFormDisabled(disabled) {
    streamUrlInput.disabled = disabled;
    refererUrlInput.disabled = disabled;
    filenameInput.disabled = disabled;
    document.getElementById('clean-ads').disabled = disabled;
    resolutionSelect.disabled = disabled;
    codecSelect.disabled = disabled;
    submitBtn.disabled = disabled;
    
    if (disabled) {
      submitBtn.classList.add('btn-secondary');
      submitBtn.classList.remove('btn-primary');
      submitBtn.innerHTML = `
        <svg class="btn-icon animate-spin" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
        </svg>
        Đang xử lý tải xuống...
      `;
    } else {
      submitBtn.classList.remove('btn-secondary');
      submitBtn.classList.add('btn-primary');
      submitBtn.innerHTML = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="btn-icon">
          <circle cx="12" cy="12" r="10"/>
          <polyline points="8 12 12 16 16 12"/>
          <line x1="12" y1="8" x2="12" y2="16"/>
        </svg>
        Bắt đầu tải xuống
      `;
    }
  }

  function updateStatusUI(data) {
    // Update Badge
    statusBadge.className = 'badge';
    
    let statusText = 'Khởi tạo';
    switch (data.status) {
      case 'initializing':
        statusBadge.classList.add('badge-initializing');
        statusText = 'Khởi tạo';
        break;
      case 'analyzing':
        statusBadge.classList.add('badge-analyzing');
        statusText = 'Phân tích';
        break;
      case 'downloading':
        statusBadge.classList.add('badge-downloading');
        statusText = 'Đang tải';
        break;
      case 'completed':
        statusBadge.classList.add('badge-completed');
        statusText = 'Hoàn thành';
        break;
      case 'failed':
        statusBadge.classList.add('badge-failed');
        statusText = 'Thất bại';
        break;
      case 'cancelled':
        statusBadge.classList.add('badge-cancelled');
        statusText = 'Đã hủy';
        break;
    }
    statusBadge.textContent = statusText;

    // Update Progress
    const pct = data.progress || 0;
    progressBar.style.width = `${pct}%`;
    progressPercentage.textContent = `${pct}%`;

    // Speed, Time, Size, Filename, ETA
    downloadSpeed.textContent = data.speed || '0.00x';
    statTime.textContent = data.elapsedTime || '00:00:00';
    statSize.textContent = data.size || '0 MB';
    statEta.textContent = data.eta || '--:--:--';
    outputFilename.textContent = data.filename || 'video.mp4';

    // Handle errors
    if (data.error) {
      showError(data.error);
    }
  }

  function showError(msg) {
    errorMessage.textContent = msg;
    errorMessage.classList.remove('hidden');
  }

  function handleDownloadEnd(status) {
    cancelBtn.classList.add('hidden');
    resetBtn.classList.remove('hidden');
    
    if (status === 'completed') {
      // Small visual reward
      progressBar.style.width = '100%';
      progressPercentage.textContent = '100%';
    }
  }
});
