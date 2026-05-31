/*
 * PPG 심박 측정기 — 핵심 신호처리
 *
 * 원리: 손가락 모세혈관의 혈류량은 심장 박동에 따라 변한다.
 *       카메라+플래시로 손가락을 비추면 프레임마다 들어오는
 *       빨강(R) 채널 평균값이 맥박에 따라 미세하게 진동한다(PPG 신호).
 *
 * 파이프라인:
 *   1) 획득(acquire)  : 매 프레임 R채널 평균 + 타임스탬프 수집
 *   2) 전처리(detrend): 이동평균을 빼서 저주파 추세 제거(밴드패스 효과)
 *   3) 특징추출       : 피크 검출 → 박동 간격(IBI) → 심박수(BPM), HRV(RMSSD)
 */

(() => {
  "use strict";

  // ---- 설정값 ----
  const WINDOW_SEC = 10;        // 분석에 사용하는 슬라이딩 윈도우 길이(초)
  const MIN_BPM = 40;           // 검출 허용 최소 심박수
  const MAX_BPM = 180;          // 검출 허용 최대 심박수
  const DETREND_WIN = 0.75;     // 추세 제거용 이동평균 창(초) — 약 1.3Hz 이하 차단

  // ---- DOM ----
  const video = document.getElementById("video");
  const sampler = document.getElementById("sampler");
  const sctx = sampler.getContext("2d", { willReadFrequently: true });
  const wave = document.getElementById("waveform");
  const wctx = wave.getContext("2d");
  const startBtn = document.getElementById("startBtn");
  const stopBtn = document.getElementById("stopBtn");
  const statusEl = document.getElementById("status");
  const bpmEl = document.getElementById("bpmValue");
  const hrvEl = document.getElementById("hrvValue");

  // ---- 상태 ----
  let stream = null;
  let track = null;
  let running = false;
  let samples = [];   // { t: ms, v: 평균R }
  let rafId = null;

  function setStatus(msg) { statusEl.textContent = msg; }

  // === 1) 카메라 시작 ===
  async function start() {
    try {
      setStatus("카메라 권한 요청 중...");
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: 320, height: 240 },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
      track = stream.getVideoTracks()[0];

      // 플래시(토치) 켜기 시도 — 지원 기기에서만 동작
      try {
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        if (caps.torch) {
          await track.applyConstraints({ advanced: [{ torch: true }] });
          setStatus("측정 중... 손가락으로 카메라와 플래시를 부드럽게 덮으세요.");
        } else {
          setStatus("측정 중... (이 기기는 플래시 제어 미지원 — 밝은 곳에서 손가락을 대세요)");
        }
      } catch {
        setStatus("측정 중... 손가락을 카메라에 대고 가만히 유지하세요.");
      }

      samples = [];
      running = true;
      startBtn.disabled = true;
      stopBtn.disabled = false;
      loop();
    } catch (err) {
      setStatus("카메라를 열 수 없습니다: " + err.message + " (HTTPS 환경인지 확인하세요)");
    }
  }

  // === 정지 ===
  function stop() {
    running = false;
    if (rafId) cancelAnimationFrame(rafId);
    if (track) { try { track.applyConstraints({ advanced: [{ torch: false }] }); } catch {} }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = track = null;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    setStatus("정지되었습니다. 다시 측정하려면 시작을 누르세요.");
  }

  // === 메인 루프: 프레임마다 R채널 평균 수집 ===
  function loop() {
    if (!running) return;

    // 중앙 영역만 샘플링 (가장자리 노이즈 배제)
    sctx.drawImage(video, 0, 0, sampler.width, sampler.height);
    const { data } = sctx.getImageData(25, 25, 50, 50); // 중앙 50x50
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += data[i]; // R 채널
    const meanR = sum / (data.length / 4);

    const now = performance.now();
    samples.push({ t: now, v: meanR });

    // 윈도우 밖 오래된 샘플 제거
    const cutoff = now - WINDOW_SEC * 1000;
    while (samples.length && samples[0].t < cutoff) samples.shift();

    analyze();
    rafId = requestAnimationFrame(loop);
  }

  // === 2)+3) 전처리 + 특징추출 ===
  function analyze() {
    if (samples.length < 30) {
      drawWave([]);
      return;
    }

    // 손가락 감지: R채널이 충분히 밝아야(혈류 비침) 유효
    const avg = samples.reduce((a, s) => a + s.v, 0) / samples.length;
    if (avg < 30) {
      setStatus("신호가 약합니다 — 손가락으로 카메라를 완전히 덮어주세요.");
      drawWave([]);
      return;
    }

    // 균일 간격 재샘플링 없이, 추세 제거(detrend)로 밴드패스 근사
    const detr = detrend(samples, DETREND_WIN);
    drawWave(detr);

    // 피크 검출
    const peaks = findPeaks(detr);
    if (peaks.length < 3) { return; }

    // 박동 간격(IBI, ms) 계산
    const ibis = [];
    for (let i = 1; i < peaks.length; i++) {
      ibis.push(peaks[i].t - peaks[i - 1].t);
    }
    // 생리학적으로 비현실적인 간격 제거
    const valid = ibis.filter((x) => x > 60000 / MAX_BPM && x < 60000 / MIN_BPM);
    if (valid.length < 2) return;

    const meanIBI = valid.reduce((a, b) => a + b, 0) / valid.length;
    const bpm = Math.round(60000 / meanIBI);
    bpmEl.textContent = bpm;

    // HRV (RMSSD): 인접 IBI 차이의 제곱평균제곱근
    let sq = 0;
    for (let i = 1; i < valid.length; i++) {
      const d = valid[i] - valid[i - 1];
      sq += d * d;
    }
    const rmssd = Math.round(Math.sqrt(sq / (valid.length - 1)));
    hrvEl.textContent = rmssd;
  }

  // 이동평균을 빼서 저주파 추세 제거 (고역통과 + DC 제거)
  function detrend(arr, winSec) {
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const t0 = arr[i].t - (winSec * 1000) / 2;
      const t1 = arr[i].t + (winSec * 1000) / 2;
      let sum = 0, n = 0;
      for (let j = 0; j < arr.length; j++) {
        if (arr[j].t >= t0 && arr[j].t <= t1) { sum += arr[j].v; n++; }
      }
      out.push({ t: arr[i].t, v: arr[i].v - sum / n });
    }
    return out;
  }

  // 단순 피크 검출: 좌우보다 크고, 최소 간격 + 동적 임계 충족
  function findPeaks(arr) {
    if (arr.length < 3) return [];
    const vals = arr.map((s) => s.v);
    const std = Math.sqrt(vals.reduce((a, v) => a + v * v, 0) / vals.length);
    const thresh = std * 0.5; // 동적 임계
    const minGap = 60000 / MAX_BPM; // ms

    const peaks = [];
    for (let i = 1; i < arr.length - 1; i++) {
      if (arr[i].v > arr[i - 1].v && arr[i].v >= arr[i + 1].v && arr[i].v > thresh) {
        if (!peaks.length || arr[i].t - peaks[peaks.length - 1].t > minGap) {
          peaks.push(arr[i]);
        } else if (arr[i].v > peaks[peaks.length - 1].v) {
          peaks[peaks.length - 1] = arr[i]; // 더 높은 피크로 교체
        }
      }
    }
    return peaks;
  }

  // === 파형 그리기 ===
  function drawWave(arr) {
    const w = wave.width, h = wave.height;
    wctx.clearRect(0, 0, w, h);
    if (arr.length < 2) return;

    const vals = arr.map((s) => s.v);
    const min = Math.min(...vals), max = Math.max(...vals);
    const range = max - min || 1;

    wctx.beginPath();
    wctx.strokeStyle = "#2f6fed";
    wctx.lineWidth = 2;
    arr.forEach((s, i) => {
      const x = (i / (arr.length - 1)) * w;
      const y = h - ((s.v - min) / range) * (h - 20) - 10;
      i === 0 ? wctx.moveTo(x, y) : wctx.lineTo(x, y);
    });
    wctx.stroke();
  }

  startBtn.addEventListener("click", start);
  stopBtn.addEventListener("click", stop);
})();
