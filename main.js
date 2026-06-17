import MP4Box from 'mp4box';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

const TARGET_SIZE_MB = 20;
const TARGET_SIZE_BYTES = TARGET_SIZE_MB * 1024 * 1024;
const SAFETY_MARGIN = 0.90;

let selectedFile = null;
let compressedBlob = null;

const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const fileInfo = document.getElementById('fileInfo');
const fileName = document.getElementById('fileName');
const fileSize = document.getElementById('fileSize');
const removeFile = document.getElementById('removeFile');
const progressContainer = document.getElementById('progressContainer');
const progressFill = document.getElementById('progressFill');
const progressValue = document.getElementById('progressValue');
const progressLabel = document.getElementById('progressLabel');
const status = document.getElementById('status');
const actions = document.getElementById('actions');
const compressBtn = document.getElementById('compressBtn');
const compressBtnText = document.getElementById('compressBtnText');
const result = document.getElementById('result');
const originalSizeEl = document.getElementById('originalSize');
const compressedSizeEl = document.getElementById('compressedSize');
const reductionEl = document.getElementById('reduction');
const downloadBtn = document.getElementById('downloadBtn');
const resetBtn = document.getElementById('resetBtn');

function formatSize(bytes) {
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(2)} MB`;
}

function showStatus(message, type) {
  status.textContent = message;
  status.className = `status visible ${type}`;
}

function hideStatus() {
  status.className = 'status';
}

function setProgress(percent, label) {
  const clamped = Math.min(Math.max(percent, 0), 100);
  progressFill.style.width = `${clamped}%`;
  progressValue.textContent = `${Math.round(clamped)}%`;
  if (label) progressLabel.textContent = label;
}

function resetUI(full = false) {
  if (full) {
    fileInfo.className = 'file-info';
    fileInput.value = '';
    selectedFile = null;
    compressedBlob = null;
  }
  progressContainer.className = 'progress-container';
  setProgress(0, 'Processing...');
  hideStatus();
  actions.style.display = 'none';
  result.className = 'result';
  compressBtn.disabled = false;
  compressBtnText.textContent = 'Compress Video';
}

function getVideoDuration(file) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.onloadedmetadata = () => { URL.revokeObjectURL(video.src); resolve(video.duration); };
    video.onerror = () => resolve(0);
    video.src = URL.createObjectURL(file);
  });
}

function getCodecFromDescription(track, mp4boxFile) {
  try {
    const stsd = mp4boxFile.getTrackById(track.id)?.mdia?.minf?.stbl?.stsd;
    const entry = stsd?.entries?.[0];
    if (!entry) return null;
    const name = entry.type?.toLowerCase();
    if (name === 'avc1' || name === 'avc3') {
      const avcc = entry.avcC;
      if (avcc) {
        const p = avcc.AVCProfileIndication.toString(16).padStart(2, '0');
        const c = avcc.profile_compatibility.toString(16).padStart(2, '0');
        const l = avcc.AVCLevelIndication.toString(16).padStart(2, '0');
        return `avc1.${p}${c}${l}`;
      }
    }
    if (name === 'hvc1' || name === 'hev1') return 'hev1.1.6.L93.B0';
    if (name === 'vp09') return 'vp09.00.10.08';
    if (name === 'av01') return 'av01.0.04M.08';
  } catch { /* ignore */ }
  return null;
}

function extractDecoderDescription(track, mp4boxFile) {
  try {
    const stsd = mp4boxFile.getTrackById(track.id)?.mdia?.minf?.stbl?.stsd;
    const entry = stsd?.entries?.[0];
    if (!entry) return undefined;
    const box = entry.avcC ?? entry.hvcC ?? null;
    if (box) {
      const stream = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
      box.write(stream);
      return new Uint8Array(stream.buffer, 8);
    }
  } catch { /* ignore */ }
  return undefined;
}

async function compressVideo(file, onProgress) {
  const duration = await getVideoDuration(file);
  if (!duration || duration <= 0) throw new Error('Could not read video duration.');

  const audioBitsPerSec = 96000;
  const totalBits = TARGET_SIZE_BYTES * 8 * SAFETY_MARGIN;
  const videoBitrate = Math.max(Math.floor(totalBits / duration) - audioBitsPerSec, 150000);

  onProgress(2, 'Reading file...');
  const fileBuffer = await file.arrayBuffer();

  return new Promise((resolve, reject) => {
    const mp4boxFile = MP4Box.createFile();
    let videoTrack = null;
    let audioTrack = null;
    let muxer = null;
    let videoEncoder = null;
    let audioEncoder = null;
    let videoDecoder = null;
    let audioDecoder = null;

    // Track how many samples mp4box has delivered per track
    let videoSamplesReceived = 0;
    let audioSamplesReceived = 0;
    let videoSamplesTotal = 0;
    let audioSamplesTotal = 0;
    let allSamplesDelivered = false;

    async function flushAndFinalize() {
      if (allSamplesDelivered) return;
      allSamplesDelivered = true;

      try {
        onProgress(92, 'Flushing encoder...');

        if (videoDecoder && videoDecoder.state !== 'closed') await videoDecoder.flush();
        if (videoEncoder && videoEncoder.state !== 'closed') await videoEncoder.flush();
        if (audioDecoder && audioDecoder.state !== 'closed') await audioDecoder.flush();
        if (audioEncoder && audioEncoder.state !== 'closed') await audioEncoder.flush();

        onProgress(97, 'Finalizing...');
        muxer.finalize();

        onProgress(100, 'Done!');
        resolve(new Blob([muxer.target.buffer], { type: 'video/mp4' }));
      } catch (err) {
        reject(err);
      }
    }

    mp4boxFile.onError = reject;

    mp4boxFile.onReady = (info) => {
      videoTrack = info.videoTracks?.[0] ?? null;
      audioTrack = info.audioTracks?.[0] ?? null;

      if (!videoTrack) { reject(new Error('No video track found.')); return; }

      videoSamplesTotal = videoTrack.nb_samples;
      audioSamplesTotal = audioTrack?.nb_samples ?? 0;

      const width = videoTrack.video.width;
      const height = videoTrack.video.height;

      muxer = new Muxer({
        target: new ArrayBufferTarget(),
        fastStart: 'in-memory',
        video: { codec: 'avc', width, height },
        audio: audioTrack
          ? { codec: 'aac', numberOfChannels: audioTrack.audio.channel_count, sampleRate: audioTrack.audio.sample_rate }
          : undefined,
      });

      videoEncoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: reject,
      });
      videoEncoder.configure({
        codec: 'avc1.4d0028',
        width,
        height,
        bitrate: videoBitrate,
        latencyMode: 'quality',
        avc: { format: 'avc' },
      });

      let framesEncoded = 0;
      videoDecoder = new VideoDecoder({
        output: (frame) => {
          const isKey = framesEncoded % 90 === 0;
          videoEncoder.encode(frame, { keyFrame: isKey });
          frame.close();
          framesEncoded++;
          // Progress: 5–90% based on video samples delivered to mp4box
          const pct = 5 + (videoSamplesReceived / videoSamplesTotal) * 85;
          onProgress(pct, `Encoding... (${Math.round(pct)}%)`);
        },
        error: reject,
      });

      const decCodec = getCodecFromDescription(videoTrack, mp4boxFile);
      const decDesc = extractDecoderDescription(videoTrack, mp4boxFile);
      const decConfig = { codec: decCodec ?? 'avc1.42001e', codedWidth: width, codedHeight: height };
      if (decDesc) decConfig.description = decDesc;
      videoDecoder.configure(decConfig);

      if (audioTrack) {
        audioEncoder = new AudioEncoder({
          output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
          error: reject,
        });
        audioEncoder.configure({
          codec: 'mp4a.40.2',
          sampleRate: audioTrack.audio.sample_rate,
          numberOfChannels: audioTrack.audio.channel_count,
          bitrate: audioBitsPerSec,
        });

        audioDecoder = new AudioDecoder({
          output: (data) => { audioEncoder.encode(data); data.close(); },
          error: reject,
        });
        const audioCodec = audioTrack.codec?.startsWith('mp4a') ? audioTrack.codec : 'mp4a.40.2';
        audioDecoder.configure({
          codec: audioCodec,
          sampleRate: audioTrack.audio.sample_rate,
          numberOfChannels: audioTrack.audio.channel_count,
        });
      }

      mp4boxFile.setExtractionOptions(videoTrack.id, null, { nbSamples: 100 });
      if (audioTrack) mp4boxFile.setExtractionOptions(audioTrack.id, null, { nbSamples: 100 });

      onProgress(5, 'Decoding...');
      mp4boxFile.start();
    };

    mp4boxFile.onSamples = (trackId, _ref, samples) => {
      if (!samples.length) return;

      if (trackId === videoTrack?.id) {
        videoSamplesReceived += samples.length;
        for (const s of samples) {
          videoDecoder.decode(new EncodedVideoChunk({
            type: s.is_sync ? 'key' : 'delta',
            timestamp: (s.cts / s.timescale) * 1e6,
            duration: (s.duration / s.timescale) * 1e6,
            data: s.data,
          }));
        }
      } else if (audioTrack && trackId === audioTrack.id && audioDecoder) {
        audioSamplesReceived += samples.length;
        for (const s of samples) {
          audioDecoder.decode(new EncodedAudioChunk({
            type: s.is_sync ? 'key' : 'delta',
            timestamp: (s.cts / s.timescale) * 1e6,
            duration: (s.duration / s.timescale) * 1e6,
            data: s.data,
          }));
        }
      }

      // Finalize once every sample from every track has been delivered
      const videoDone = videoSamplesReceived >= videoSamplesTotal;
      const audioDone = audioSamplesTotal === 0 || audioSamplesReceived >= audioSamplesTotal;
      if (videoDone && audioDone) {
        flushAndFinalize();
      }
    };

    fileBuffer.fileStart = 0;
    mp4boxFile.appendBuffer(fileBuffer);
    mp4boxFile.flush();
  });
}

// ---- UI wiring ----

dropZone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('click', (e) => e.stopPropagation());
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', (e) => { if (e.target.files.length) handleFile(e.target.files[0]); });

function handleFile(file) {
  if (!file.type.startsWith('video/')) { showStatus('Please select a video file.', 'error'); return; }
  const mb = file.size / (1024 * 1024);
  if (mb > 500) { showStatus(`File too large (${formatSize(file.size)}). Max 500MB.`, 'error'); return; }

  resetUI(true);
  selectedFile = file;
  fileName.textContent = file.name;
  fileSize.textContent = formatSize(file.size);
  fileInfo.className = 'file-info visible';
  actions.style.display = 'flex';

  if (mb < 20) showStatus(`Video is already under 20MB (${formatSize(file.size)})`, 'success');
}

removeFile.addEventListener('click', () => resetUI(true));

compressBtn.addEventListener('click', async () => {
  if (!selectedFile) return;

  const inputMb = selectedFile.size / (1024 * 1024);
  if (inputMb < 20) { showStatus('Video is already under 20MB — no compression needed.', 'success'); return; }

  if (!('VideoEncoder' in window)) {
    showStatus('Your browser does not support WebCodecs. Please use Chrome 94+ or Edge 94+.', 'error');
    return;
  }

  compressBtn.disabled = true;
  compressBtnText.textContent = 'Compressing...';
  result.className = 'result';
  hideStatus();
  progressContainer.className = 'progress-container visible';

  try {
    const output = await compressVideo(selectedFile, (percent, label) => setProgress(percent, label));
    compressedBlob = output;

    const reductionPct = ((1 - output.size / selectedFile.size) * 100).toFixed(1);
    originalSizeEl.textContent = formatSize(selectedFile.size);
    compressedSizeEl.textContent = formatSize(output.size);
    reductionEl.textContent = `${reductionPct}%`;

    actions.style.display = 'none';
    result.className = 'result visible';
  } catch (err) {
    console.error(err);
    showStatus(`Compression failed: ${err.message}`, 'error');
    compressBtn.disabled = false;
    compressBtnText.textContent = 'Compress Video';
    progressContainer.className = 'progress-container';
  }
});

downloadBtn.addEventListener('click', () => {
  if (!compressedBlob) return;
  const baseName = selectedFile.name.replace(/\.[^/.]+$/, '');
  const url = URL.createObjectURL(compressedBlob);
  const a = Object.assign(document.createElement('a'), { href: url, download: `${baseName}_compressed.mp4` });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

resetBtn.addEventListener('click', () => resetUI(true));
