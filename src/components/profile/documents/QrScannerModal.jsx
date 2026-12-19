import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '../../../utils/api';
import { compressCameraCaptureToBlob, prepareUploadPayloadFromFile } from '../../../utils/imageUploadPrep';
import { decodeQrFromRgbaMultiEngine } from './qrVisionEngine';
import {
  SCAN_STAGE_LABELS,
  buildQrResultRows,
  classifyDecodedQrStageHint,
  getScannerOutcomePresentation,
  maskPreviewPayload,
} from './qrScannerHelpers';

const SCAN_TIMEOUT_MS = 18000;
const FINDER_RESCUE_THRESHOLD = 6;

function classifyCameraError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera permission was denied. Allow camera access in your browser address bar and click Retry Camera, or use "Upload QR Image / PDF".';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No working camera device was detected. Connect a webcam or switch to "Upload QR Image / PDF".';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is currently busy in another application. Close other camera apps and click Retry Camera.';
  }
  if (name === 'SecurityError') {
    return 'Browser blocked camera access because this page is not in a secure context (use HTTPS in production or http://localhost locally).';
  }
  return err?.message || 'Unable to access camera. Click Retry Camera or upload a QR image/PDF.';
}

export default function QrScannerModal({
  isOpen,
  initialMode = 'camera',
  targetSlot = 'AUTO',
  slotLabel = 'Government Document QR',
  onClose,
  onVerificationRefresh,
  onSwitchMethod,
  toast,
}) {
  const [scanMode, setScanMode] = useState(initialMode || 'camera'); // 'camera' | 'upload'
  const [cameraStatus, setCameraStatus] = useState('idle'); // 'idle' | 'starting' | 'scanning' | 'detected' | 'timeout' | 'stopped' | 'error'
  const [scanStage, setScanStage] = useState('idle'); // 'initializing_camera' | 'detecting_qr' | 'qr_detected' | 'decoding_qr' | 'authenticating_credential' | 'checking_issuer' | 'verification_completed' | 'not_detected_timeout' | 'decode_failed' | 'error'
  const [preferredFacing, setPreferredFacing] = useState('environment'); // 'environment' | 'user'
  const [activeCameraLabel, setActiveCameraLabel] = useState('');
  const [cameraError, setCameraError] = useState('');
  const [scanFramesCount, setScanFramesCount] = useState(0);
  const [detectedBanner, setDetectedBanner] = useState('');
  const [dobInput, setDobInput] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [outcome, setOutcome] = useState(null);
  const [submitError, setSubmitError] = useState('');
  const [cropImageSrc, setCropImageSrc] = useState('');
  const [cropZoomPct, setCropZoomPct] = useState(100);
  const [cropFileName, setCropFileName] = useState('qr-crop.png');
  const [detectedBoxPct, setDetectedBoxPct] = useState(null);

  const mountedRef = useRef(true);
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const workerRef = useRef(null);
  const loopTimerRef = useRef(null);
  const barcodeDetectorRef = useRef(null);
  const cameraStatusRef = useRef('idle');
  const scanBusyRef = useRef(false);
  const scanGenerationRef = useRef(0);
  const scanStartedAtRef = useRef(0);
  const finderHitsRef = useRef(0);
  const autoRescueAttemptedRef = useRef(false);
  const workerMsgIdRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const lastSubmittedRef = useRef('');
  const uploadQrInputRef = useRef(null);
  const dobRef = useRef('');

  useEffect(() => {
    dobRef.current = dobInput;
  }, [dobInput]);

  useEffect(() => {
    cameraStatusRef.current = cameraStatus;
  }, [cameraStatus]);

  useEffect(() => {
    mountedRef.current = true;
    if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
      try {
        barcodeDetectorRef.current = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch {
        barcodeDetectorRef.current = null;
      }
    }
    return () => {
      mountedRef.current = false;
      if (workerRef.current) {
        try {
          workerRef.current.terminate();
        } catch {
          // ignore
        }
        workerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (isOpen && initialMode) {
      setScanMode(initialMode);
    }
    if (!isOpen) {
      lastSubmittedRef.current = '';
      setDetectedBanner('');
      setScanStage('idle');
    }
  }, [isOpen, initialMode]);

  const terminateWorker = useCallback(() => {
    if (workerRef.current) {
      try {
        workerRef.current.terminate();
      } catch {
        // ignore worker cleanup errors
      }
      workerRef.current = null;
    }
  }, []);

  const stopCamera = useCallback((nextStatus = 'stopped') => {
    scanGenerationRef.current += 1;
    if (loopTimerRef.current) {
      clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
    scanBusyRef.current = false;
    terminateWorker();

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore cleanup failure
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setActiveCameraLabel('');
      if (nextStatus !== 'detected') setDetectedBoxPct(null);
      cameraStatusRef.current = nextStatus;
      setCameraStatus((prev) => (prev === 'detected' && nextStatus === 'stopped' ? prev : nextStatus));
    }
  }, [terminateWorker]);

  const submitQrToBackend = useCallback(async (payloadBody, stageHint = null) => {
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    if (mountedRef.current) {
      setVerifying(true);
      setSubmitError('');
      setOutcome(null);
      setScanStage('identifying_issuer');
    }

    const t1 = setTimeout(() => {
      if (mountedRef.current && isSubmittingRef.current) {
        setScanStage('authenticating_credential');
      }
    }, 300);
    const t2 = setTimeout(() => {
      if (mountedRef.current && isSubmittingRef.current) {
        setScanStage('checking_licence_status');
      }
    }, 750);

    try {
      let res;
      if (payloadBody?.fileBlob) {
        const fd = new FormData();
        fd.append('documentSlot', targetSlot || 'AUTO');
        if (dobRef.current) fd.append('dateOfBirth', dobRef.current);
        fd.append('consentGiven', 'true');
        fd.append('mimeType', payloadBody.mimeType || payloadBody.fileBlob.type || 'image/jpeg');
        fd.append('originalName', payloadBody.originalName || 'qr-upload.jpg');
        fd.append('file', payloadBody.fileBlob, payloadBody.originalName || 'qr-upload.jpg');
        res = await api.postFormData('/verification/qr', fd, { timeoutMs: 22000 });
      } else {
        res = await api.post(
          '/verification/qr',
          {
            documentSlot: targetSlot || 'AUTO',
            dateOfBirth: dobRef.current || undefined,
            consentGiven: true,
            ...payloadBody,
          },
          { timeoutMs: 22000 }
        );
      }
      clearTimeout(t1);
      clearTimeout(t2);
      const out = res?.outcome || res;
      if (mountedRef.current) {
        setOutcome(out);
        if (out?.status === 'UNREADABLE' || out?.reasonCode === 'QR_UNREADABLE') {
          setScanStage('decode_failed');
          setSubmitError('');
        } else {
          const isPassed = out?.verificationStatus === 'VERIFIED' || out?.universalDecision === 'VERIFIED';
          const isFailed = out?.verificationStatus === 'INVALID' || out?.universalDecision === 'INVALID' || ['REJECTED', 'REVOKED'].includes(out?.status);
          setScanStage(isFailed ? 'verification_failed' : isPassed ? 'verification_successful' : 'verification_completed');
          if (isPassed && toast) {
            toast('DRIVING LICENCE VERIFIED against trusted issuer.');
          }
        }
      }
      if (typeof onVerificationRefresh === 'function') {
        await onVerificationRefresh();
      }
    } catch (err) {
      clearTimeout(t1);
      clearTimeout(t2);
      if (mountedRef.current) {
        const errCode = String(err?.code || '').toUpperCase();
        if (errCode === 'QR_UNREADABLE_OR_DAMAGED' || (errCode === 'NO_QR_CODE_FOUND' && finderHitsRef.current > 0)) {
          setScanStage('decode_failed');
          setSubmitError('QR detected, but could not be decoded. Please try another angle or upload a clearer image.');
        } else if (err?.status === 413 || errCode === 'PAYLOAD_TOO_LARGE') {
          setScanStage('verification_failed');
          setSubmitError(err?.message || 'Image exceeds upload size limit. Crop closer to the QR code and retry.');
        } else if (err?.status === 404 || errCode === 'NOT_FOUND') {
          setScanStage('verification_failed');
          setOutcome({
            verificationStatus: 'PENDING',
            status: 'SERVICE_ERROR',
            universalDecision: 'PENDING',
            reasonCode: 'ROUTE_NOT_FOUND',
            message: err?.message || 'Verification endpoint /api/verification/qr returned 404 Not Found. Restart your backend server so latest routes are active.',
            qrDetected: Boolean(payloadBody?.fileBlob || payloadBody?.qrPayload),
            qrDecoded: Boolean(payloadBody?.qrPayload),
            signatureValid: false,
            licenceStatus: 'UNKNOWN',
            verificationMethod: payloadBody?.qrPayload ? 'CAMERA_QR_SCAN' : 'QR_FILE_UPLOAD',
            verificationTimestamp: new Date().toISOString(),
            failureReason: 'ROUTE_NOT_FOUND',
            diagnostics: { decodingSucceeded: Boolean(payloadBody?.qrPayload), signaturePresent: false, signatureVerified: false },
          });
        } else if (err?.isNetworkError || err?.status === 503 || errCode === 'PROVIDER_UNAVAILABLE') {
          setScanStage('verification_failed');
          setOutcome({
            verificationStatus: 'PENDING',
            status: 'PROVIDER_UNAVAILABLE',
            universalDecision: 'PENDING',
            reasonCode: err?.isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
            message: err?.isTimeout
              ? 'Verification request timed out. Please retry.'
              : 'Verification Service Temporarily Unavailable.',
            qrDetected: true,
            qrDecoded: Boolean(payloadBody?.qrPayload),
            signatureValid: false,
            licenceStatus: 'UNKNOWN',
            verificationMethod: payloadBody?.qrPayload ? 'CAMERA_QR_SCAN' : 'QR_FILE_UPLOAD',
            verificationTimestamp: new Date().toISOString(),
            failureReason: err?.isTimeout ? 'REQUEST_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
            diagnostics: { decodingSucceeded: Boolean(payloadBody?.qrPayload), signaturePresent: false, signatureVerified: false },
          });
        } else {
          setScanStage('verification_failed');
          const detType = err?.details?.detectedDocumentType || null;
          const isMismatchErr = errCode === 'DOCUMENT_TYPE_MISMATCH' || errCode === 'INVALID_DOCUMENT_TYPE';
          setOutcome({
            verificationStatus: isMismatchErr ? 'INVALID_DOCUMENT_TYPE' : 'INVALID',
            status: isMismatchErr ? 'INVALID_DOCUMENT_TYPE' : 'REJECTED',
            universalDecision: 'INVALID',
            detectedDocumentType: detType || undefined,
            expectedDocumentType: err?.details?.expectedDocumentType || undefined,
            reasonCode: errCode || 'QR_AUTHENTICATION_FAILED',
            message: err?.message || 'QR Authentication Failed — This QR credential could not be authenticated.',
            qrDetected: Boolean(payloadBody?.fileBlob || payloadBody?.qrPayload || finderHitsRef.current > 0),
            qrDecoded: Boolean(payloadBody?.qrPayload),
            signatureValid: false,
            licenceStatus: 'INVALID',
            verificationMethod: payloadBody?.qrPayload ? 'CAMERA_QR_SCAN' : 'QR_FILE_UPLOAD',
            verificationTimestamp: new Date().toISOString(),
            failureReason: errCode || 'QR_AUTHENTICATION_FAILED',
            diagnostics: {
              qrDetected: Boolean(payloadBody?.fileBlob || payloadBody?.qrPayload || finderHitsRef.current > 0),
              decodingSucceeded: Boolean(payloadBody?.qrPayload),
              signaturePresent: false,
              signatureVerified: false,
            },
          });
          setSubmitError('');
        }
      }
    } finally {
      isSubmittingRef.current = false;
      if (mountedRef.current) {
        setVerifying(false);
      }
    }
  }, [targetSlot, onVerificationRefresh, toast]);

  const handleDecodedPayload = useCallback(async (rawText, meta = {}) => {
    const cleanText = String(rawText || '').trim();
    if (!cleanText || cleanText === lastSubmittedRef.current || isSubmittingRef.current) {
      return;
    }
    lastSubmittedRef.current = cleanText;
    stopCamera('detected');
    const stageHint = classifyDecodedQrStageHint(cleanText);
    if (mountedRef.current) {
      setScanStage('decoding_qr');
      const engineInfo = meta.engine ? ` via ${meta.engine.toUpperCase()}` : '';
      setDetectedBanner(`QR code detected${engineInfo}. Authenticating credential... (${maskPreviewPayload(cleanText)})`);
    }
    await submitQrToBackend({ qrPayload: cleanText }, stageHint);
  }, [stopCamera, submitQrToBackend]);

  const handleWorkerDecodeResponse = useCallback(async (msg, generation, sourceCanvas) => {
    if (!mountedRef.current || generation !== scanGenerationRef.current || cameraStatusRef.current !== 'scanning') {
      return;
    }

    scanBusyRef.current = false;
    setScanFramesCount((c) => (c + 1) % 100);

    if (msg?.decodedText) {
      setScanStage('qr_detected');
      await handleDecodedPayload(msg.decodedText, { engine: msg.engine, strategy: msg.strategy });
      return;
    }

    if (msg?.finderDetected) {
      if (msg.exactFinderQuad) {
        finderHitsRef.current += 1;
      }
      setScanStage('qr_detected');
      if (msg.candidateBox && sourceCanvas?.width && sourceCanvas?.height) {
        setDetectedBoxPct({
          left: Math.max(0, Math.min(92, (msg.candidateBox.x / sourceCanvas.width) * 100)),
          top: Math.max(0, Math.min(92, (msg.candidateBox.y / sourceCanvas.height) * 100)),
          width: Math.max(8, Math.min(98, (msg.candidateBox.width / sourceCanvas.width) * 100)),
          height: Math.max(8, Math.min(98, (msg.candidateBox.height / sourceCanvas.height) * 100)),
        });
      }
      if (finderHitsRef.current >= FINDER_RESCUE_THRESHOLD && !autoRescueAttemptedRef.current && sourceCanvas) {
        autoRescueAttemptedRef.current = true;
        setScanStage('decoding_qr');
        try {
          // Send full crisp camera frame (max 1280px, lossless-like JPEG 0.93) so server Sharp/MultiFormatReader sees intact QR & margins
          const captured = await compressCameraCaptureToBlob(sourceCanvas, null, 1280, 0.93);
          stopCamera('detected');
          if (captured?.blob) {
            setDetectedBanner('QR region captured & compressed. Running server decoding & authentication...');
            await submitQrToBackend({
              fileBlob: captured.blob,
              mimeType: captured.mimeType,
              originalName: 'camera-qr-frame.jpg',
            });
            return;
          }
        } catch {
          stopCamera('detected');
        }
      }
    } else if (Date.now() - scanStartedAtRef.current >= SCAN_TIMEOUT_MS && finderHitsRef.current === 0) {
      stopCamera('timeout');
      setScanStage('not_detected_timeout');
      return;
    }

    if (cameraStatusRef.current === 'scanning' && generation === scanGenerationRef.current) {
      loopTimerRef.current = setTimeout(() => {
        captureAndDispatchFrameRef.current();
      }, 75);
    }
  }, [handleDecodedPayload, stopCamera, submitQrToBackend]);

  const captureAndDispatchFrame = useCallback(async () => {
    const generation = scanGenerationRef.current;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (
      !mountedRef.current ||
      cameraStatusRef.current !== 'scanning' ||
      isSubmittingRef.current
    ) {
      return;
    }
    if (!video || !canvas || video.readyState < 2 || scanBusyRef.current) {
      loopTimerRef.current = setTimeout(() => captureAndDispatchFrame(), 90);
      return;
    }

    if (Date.now() - scanStartedAtRef.current >= SCAN_TIMEOUT_MS && finderHitsRef.current === 0) {
      stopCamera('timeout');
      setScanStage('not_detected_timeout');
      return;
    }

    const rawW = video.videoWidth || 640;
    const rawH = video.videoHeight || 480;
    if (rawW < 64 || rawH < 64) {
      loopTimerRef.current = setTimeout(() => captureAndDispatchFrame(), 90);
      return;
    }

    // Clamp max processing resolution cleanly to preserve real-time responsiveness on 4K webcams
    const maxDim = 1280;
    const scaleDown = Math.max(rawW, rawH) > maxDim ? maxDim / Math.max(rawW, rawH) : 1;
    const w = Math.max(64, Math.round(rawW * scaleDown));
    const h = Math.max(64, Math.round(rawH * scaleDown));

    scanBusyRef.current = true;
    try {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        scanBusyRef.current = false;
        return;
      }

      ctx.drawImage(video, 0, 0, w, h);

      // Engine 1: Native Browser BarcodeDetector (hardware-accelerated on Chrome/Edge/Android)
      if (barcodeDetectorRef.current) {
        try {
          const hits = await barcodeDetectorRef.current.detect(canvas);
          if (generation !== scanGenerationRef.current || cameraStatusRef.current !== 'scanning') {
            scanBusyRef.current = false;
            return;
          }
          if (Array.isArray(hits) && hits[0]?.rawValue) {
            scanBusyRef.current = false;
            setScanStage('qr_detected');
            await handleDecodedPayload(String(hits[0].rawValue), { engine: 'barcodedetector' });
            return;
          }
        } catch {
          // Fall through seamlessly to Web Worker multi-engine pipeline
        }
      }

      const frameData = ctx.getImageData(0, 0, w, h);
      const copyBuf = frameData.data.buffer.slice(0);

      if (workerRef.current) {
        const msgId = ++workerMsgIdRef.current;
        workerRef.current.onmessage = (event) => {
          if (event?.data?.id !== msgId) return;
          handleWorkerDecodeResponse(event.data, generation, canvas);
        };
        workerRef.current.onerror = () => {
          // Disable broken worker cleanly and fallback to inline async decoding
          terminateWorker();
          const res = decodeQrFromRgbaMultiEngine({ width: w, height: h, data: new Uint8ClampedArray(copyBuf) });
          handleWorkerDecodeResponse(res, generation, canvas);
        };
        workerRef.current.postMessage({ id: msgId, width: w, height: h, buffer: copyBuf, tryRotations: true }, [copyBuf]);
      } else {
        // Safe non-worker fallback for environments where Worker is unavailable
        const res = decodeQrFromRgbaMultiEngine({ width: w, height: h, data: new Uint8ClampedArray(copyBuf) });
        await handleWorkerDecodeResponse(res, generation, canvas);
      }
    } catch {
      scanBusyRef.current = false;
      if (mountedRef.current && cameraStatusRef.current === 'scanning' && generation === scanGenerationRef.current) {
        loopTimerRef.current = setTimeout(() => captureAndDispatchFrame(), 120);
      }
    }
  }, [handleDecodedPayload, handleWorkerDecodeResponse, stopCamera, terminateWorker]);

  const captureAndDispatchFrameRef = useRef(captureAndDispatchFrame);
  useEffect(() => {
    captureAndDispatchFrameRef.current = captureAndDispatchFrame;
  }, [captureAndDispatchFrame]);

  const startCamera = useCallback(async (facingOverride = null) => {
    stopCamera('starting');
    if (!mountedRef.current) return;

    setScanStage('initializing_camera');
    setCameraError('');
    setDetectedBanner('');
    setSubmitError('');
    setOutcome(null);
    lastSubmittedRef.current = '';
    finderHitsRef.current = 0;
    autoRescueAttemptedRef.current = false;

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setCameraStatus('error');
      setScanStage('error');
      setCameraError('Live camera requires a secure context (HTTPS in production, or http://localhost locally).');
      return;
    }
    if (!navigator?.mediaDevices?.getUserMedia) {
      setCameraStatus('error');
      setScanStage('error');
      setCameraError('Live camera access is unavailable in this browser. Switch to "Upload QR Image / PDF" instead.');
      return;
    }

    const desiredFacing = facingOverride || preferredFacing || 'environment';
    const constraintChain = [
      { video: { facingMode: { ideal: desiredFacing }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false },
      { video: { facingMode: { ideal: desiredFacing }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
      { video: { facingMode: desiredFacing === 'environment' ? 'user' : 'environment' }, audio: false },
      { video: true, audio: false },
    ];

    let stream = null;
    let lastErr = null;
    for (const constraints of constraintChain) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        if (stream) break;
      } catch (err) {
        lastErr = err;
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError' || err?.name === 'SecurityError') {
          break;
        }
      }
    }

    if (!stream) {
      if (mountedRef.current) {
        setCameraStatus('error');
        setScanStage('error');
        setCameraError(classifyCameraError(lastErr));
      }
      return;
    }

    if (!mountedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    streamRef.current = stream;
    const track = stream.getVideoTracks()[0];
    setActiveCameraLabel(track?.label || (desiredFacing === 'environment' ? 'Rear Camera' : 'Front Camera'));
    if (track && typeof track.applyConstraints === 'function') {
      const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
      const adv = {};
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
      if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) adv.exposureMode = 'continuous';
      if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) adv.whiteBalanceMode = 'continuous';
      if (Object.keys(adv).length > 0) {
        track.applyConstraints({ advanced: [adv] }).catch(() => {});
      }
    }

    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      await videoRef.current.play().catch(() => {});
    }

    if (typeof Worker !== 'undefined' && !workerRef.current) {
      try {
        workerRef.current = new Worker(new URL('./qrDecoder.worker.js', import.meta.url), { type: 'module' });
      } catch {
        workerRef.current = null;
      }
    }

    scanStartedAtRef.current = Date.now();
    cameraStatusRef.current = 'scanning';
    setDetectedBoxPct(null);
    setCameraStatus('scanning');
    setScanStage('camera_ready');
    setTimeout(() => {
      if (mountedRef.current && cameraStatusRef.current === 'scanning' && finderHitsRef.current === 0) {
        setScanStage('detecting_qr');
      }
    }, 220);
    loopTimerRef.current = setTimeout(() => {
      captureAndDispatchFrameRef.current();
    }, 90);
  }, [preferredFacing, stopCamera]);

  useEffect(() => {
    if (!isOpen || scanMode !== 'camera') {
      stopCamera('idle');
      return undefined;
    }
    startCamera(preferredFacing);
    return () => {
      stopCamera('idle');
    };
  }, [isOpen, scanMode]); // trigger cleanly on modal open or mode toggle; camera toggle invokes startCamera directly

  const handleQrFileSelected = async (file) => {
    if (!file || isSubmittingRef.current) return;
    setSubmitError('');
    setOutcome(null);
    setDetectedBanner('');
    finderHitsRef.current = 0;
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const mime = file.type || (ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');
    if (!['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(mime)) {
      setSubmitError('Only PNG, JPG, JPEG, WEBP, or PDF files containing QR codes are supported.');
      return;
    }
    setScanStage('decoding_qr');
    try {
      if (mime.startsWith('image/')) {
        const previewUrl = URL.createObjectURL(file);
        setCropImageSrc((prev) => {
          if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
          return previewUrl;
        });
        setCropZoomPct(100);
        setCropFileName(file.name);
      } else {
        setCropImageSrc((prev) => {
          if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
          return '';
        });
      }

      const prepared = await prepareUploadPayloadFromFile(file, {
        extractQrFirst: true,
        maxDimension: 1400,
        targetMaxBytes: 1.8 * 1024 * 1024,
      });

      if (prepared.kind === 'qr_text' && prepared.qrPayload) {
        const stageHint = classifyDecodedQrStageHint(prepared.qrPayload);
        setDetectedBanner(`QR extracted client-side${prepared.engine ? ` via ${prepared.engine.toUpperCase()}` : ''}. Authenticating credential... (${maskPreviewPayload(prepared.qrPayload)})`);
        await submitQrToBackend({ qrPayload: prepared.qrPayload }, stageHint);
        return;
      }

      await submitQrToBackend({
        fileBlob: prepared.blob,
        mimeType: prepared.mimeType,
        originalName: prepared.originalName,
      });
    } catch (err) {
      setSubmitError(err?.message || 'Unable to process uploaded QR file.');
    }
  };

  const handleSubmitCroppedQr = async () => {
    if (!cropImageSrc || isSubmittingRef.current) return;
    setScanStage('decoding_qr');
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Unable to load image for cropping.'));
        el.src = cropImageSrc;
      });
      const ratio = Math.max(0.25, Math.min(1, cropZoomPct / 100));
      const sw = Math.max(64, Math.round(img.width * ratio));
      const sh = Math.max(64, Math.round(img.height * ratio));
      const sx = Math.round((img.width - sw) / 2);
      const sy = Math.round((img.height - sh) / 2);
      const c = document.createElement('canvas');
      c.width = sw;
      c.height = sh;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const compressed = await compressCameraCaptureToBlob(c, null, 720, 0.9);
      await submitQrToBackend({
        fileBlob: compressed.blob,
        mimeType: compressed.mimeType,
        originalName: `${cropFileName.replace(/\.\w+$/, '')}-cropped.jpg`,
      });
    } catch (err) {
      setSubmitError(err?.message || 'Crop & verify failed.');
    }
  };

  const meta = useMemo(() => getScannerOutcomePresentation(outcome), [outcome]);
  const qrResultRows = useMemo(() => buildQrResultRows(outcome), [outcome]);

  const handleRetryScan = useCallback(() => {
    setOutcome(null);
    setSubmitError('');
    setDetectedBanner('');
    lastSubmittedRef.current = '';
    finderHitsRef.current = 0;
    autoRescueAttemptedRef.current = false;
    if (scanMode === 'camera') {
      startCamera(preferredFacing);
    } else {
      setCropImageSrc((prev) => {
        if (prev && prev.startsWith('blob:')) URL.revokeObjectURL(prev);
        return '';
      });
      setScanStage('idle');
    }
  }, [scanMode, preferredFacing, startCamera]);

  if (!isOpen) return null;

  return (
    <div
      className="profile-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Scan or Upload QR for ${slotLabel}`}
      onClick={() => {
        if (!verifying) {
          stopCamera('idle');
          onClose();
        }
      }}
    >
      <div className="profile-modal-dialog" style={{ maxWidth: '540px' }} onClick={(e) => e.stopPropagation()}>
        <div className="profile-modal-header">
          <h3 className="profile-modal-title">QR Authentication — {slotLabel}</h3>
          <button
            type="button"
            className="btn-modal-close-x"
            onClick={() => {
              stopCamera('idle');
              onClose();
            }}
            aria-label="Close QR Scanner"
          >
            ✕
          </button>
        </div>

        <p style={{ margin: '0 0 10px', fontSize: '12.5px', color: 'var(--ink-soft, #64748b)', lineHeight: 1.5 }}>
          Point your camera at your Driving Licence / Aadhaar QR or upload a QR image/PDF. Decoded QRs are checked against trusted issuer signatures and official APIs.
        </p>

        <div style={{ display: 'flex', gap: '8px', marginBottom: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="doc-action-chip"
            style={scanMode === 'camera' ? { borderColor: '#f59e0b', fontWeight: 600 } : undefined}
            onClick={() => {
              setOutcome(null);
              setSubmitError('');
              setDetectedBanner('');
              setScanMode('camera');
            }}
          >
            📷 Scan QR (Camera)
          </button>
          <button
            type="button"
            className="doc-action-chip"
            style={scanMode === 'upload' ? { borderColor: '#f59e0b', fontWeight: 600 } : undefined}
            onClick={() => {
              stopCamera('stopped');
              setOutcome(null);
              setSubmitError('');
              setDetectedBanner('');
              setScanMode('upload');
            }}
          >
            🖼️ Upload QR Image / PDF
          </button>
          <input
            type="date"
            value={dobInput}
            onChange={(e) => setDobInput(e.target.value)}
            aria-label="Date of Birth (optional for official issuer lookup)"
            title="Optional DOB if issuer API requires DOB confirmation"
            style={{ marginLeft: 'auto', padding: '5px 8px', borderRadius: '6px', border: '1px solid var(--line, rgba(255,255,255,0.16))', background: 'var(--paper)', color: 'var(--ink)', fontSize: '11.5px' }}
          />
        </div>

        {scanMode === 'camera' ? (
          <div style={{ marginBottom: '12px' }}>
            <div style={{ position: 'relative', borderRadius: '10px', overflow: 'hidden', background: '#090d16', border: '1px solid var(--line, rgba(255,255,255,0.14))', minHeight: '220px' }}>
              <video
                ref={videoRef}
                muted
                playsInline
                autoPlay
                style={{
                  width: '100%',
                  maxHeight: '270px',
                  objectFit: 'cover',
                  display: cameraStatus === 'scanning' || cameraStatus === 'starting' ? 'block' : 'none',
                }}
              />
              <canvas ref={canvasRef} style={{ display: 'none' }} />

              {cameraStatus === 'scanning' && (
                <>
                  <div
                    className={`qr-vf-frame${scanStage === 'qr_detected' ? ' is-detected' : ''}`}
                    aria-hidden="true"
                  >
                    <span className="qr-vf-bracket tl" />
                    <span className="qr-vf-bracket tr" />
                    <span className="qr-vf-bracket bl" />
                    <span className="qr-vf-bracket br" />
                    <span className="qr-vf-laser" />
                  </div>
                  {detectedBoxPct && (
                    <div
                      className="qr-vf-highlight"
                      aria-hidden="true"
                      style={{
                        left: `${detectedBoxPct.left}%`,
                        top: `${detectedBoxPct.top}%`,
                        width: `${detectedBoxPct.width}%`,
                        height: `${detectedBoxPct.height}%`,
                      }}
                    />
                  )}
                </>
              )}

              {cameraStatus === 'starting' && (
                <div style={{ padding: '44px 16px', textAlign: 'center', fontSize: '12.5px', color: '#cbd5e1' }}>
                  {SCAN_STAGE_LABELS.initializing_camera}...
                </div>
              )}

              {cameraStatus === 'timeout' && (
                <div style={{ padding: '34px 16px', textAlign: 'center', fontSize: '12.5px', color: '#fcd34d', lineHeight: 1.5 }} role="status">
                  {SCAN_STAGE_LABELS.not_detected_timeout}
                </div>
              )}

              {cameraStatus === 'stopped' && (
                <div style={{ padding: '44px 16px', textAlign: 'center', fontSize: '12.5px', color: '#94a3b8' }}>
                  Camera paused. Click <strong>▶ Start Camera</strong> to scan another QR code.
                </div>
              )}

              {cameraStatus === 'error' && cameraError && (
                <div style={{ padding: '20px 16px', fontSize: '12.5px', color: '#fecaca', lineHeight: 1.5 }} role="alert">
                  <strong>Camera Unavailable:</strong> {cameraError}
                </div>
              )}
            </div>

            {cameraStatus === 'scanning' && (
              <div style={{ marginTop: '8px', display: 'grid', gap: '4px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', color: 'var(--ink-soft, #94a3b8)' }}>
                  <span>
                    {scanStage === 'qr_detected' ? '🟡' : '🟢'} Live QR Detection Active ({activeCameraLabel || 'Camera'})
                  </span>
                  <span>{SCAN_STAGE_LABELS[scanStage] || SCAN_STAGE_LABELS.detecting_qr}</span>
                </div>
                <div style={{ height: '4px', width: '100%', background: 'rgba(148,163,184,0.2)', borderRadius: '999px', overflow: 'hidden' }}>
                  <div
                    style={{
                      height: '100%',
                      width: `${Math.max(15, (scanFramesCount % 100))}%`,
                      background: scanStage === 'qr_detected' ? '#22c55e' : '#f59e0b',
                      transition: 'width 150ms linear',
                    }}
                  />
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' }}>
              {cameraStatus !== 'scanning' ? (
                <button
                  type="button"
                  className="doc-choose-file-btn"
                  style={{ border: 'none', cursor: 'pointer' }}
                  disabled={verifying}
                  onClick={() => startCamera(preferredFacing)}
                >
                  {cameraStatus === 'error' || cameraStatus === 'detected' || cameraStatus === 'timeout' ? '🔄 Retry Camera' : '▶ Start Camera'}
                </button>
              ) : (
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => stopCamera('stopped')}
                >
                  ⏹ Stop Camera
                </button>
              )}

              <button
                type="button"
                className="doc-action-chip"
                onClick={() => {
                  const nextFacing = preferredFacing === 'environment' ? 'user' : 'environment';
                  setPreferredFacing(nextFacing);
                  if (cameraStatus === 'scanning' || cameraStatus === 'error' || cameraStatus === 'timeout') {
                    startCamera(nextFacing);
                  }
                }}
              >
                🔁 {preferredFacing === 'environment' ? 'Use Front Camera' : 'Use Rear Camera'}
              </button>

              {(cameraError || cameraStatus === 'timeout') && (
                <button
                  type="button"
                  className="doc-action-chip"
                  onClick={() => {
                    stopCamera('stopped');
                    setScanMode('upload');
                  }}
                >
                  🖼️ Upload QR Image Instead
                </button>
              )}
            </div>
          </div>
        ) : (
          <div style={{ marginBottom: '12px' }}>
            <div
              className="doc-dropzone-centered"
              role="button"
              tabIndex={0}
              onClick={() => !verifying && uploadQrInputRef.current?.click()}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && !verifying) {
                  e.preventDefault();
                  uploadQrInputRef.current?.click();
                }
              }}
            >
              <strong className="doc-dropzone-main-label">
                {verifying ? (SCAN_STAGE_LABELS[scanStage] || 'Decoding & verifying QR...') : 'Select QR photo, cropped QR, card photo, or PDF'}
              </strong>
              <small className="doc-dropzone-sub-label">
                PNG, JPG, JPEG, WEBP or PDF — auto-rotates &amp; scans multi-page PDFs
              </small>
              <span className="doc-choose-file-btn">
                {verifying ? 'Inspecting...' : '↑ Choose QR File'}
              </span>
              <input
                ref={uploadQrInputRef}
                type="file"
                accept=".png,.jpg,.jpeg,.webp,.pdf"
                style={{ display: 'none' }}
                disabled={verifying}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleQrFileSelected(f);
                  e.target.value = '';
                }}
              />
            </div>
          </div>
        )}

        {cropImageSrc && scanMode === 'upload' && (
          <div className="doc-file-preview-box" style={{ marginBottom: '12px', padding: '10px', display: 'grid', gap: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <strong style={{ fontSize: '12px' }}>Crop / Retake QR Area ({cropZoomPct}%)</strong>
              <button
                type="button"
                className="doc-action-chip"
                onClick={() => {
                  setCropImageSrc('');
                  setOutcome(null);
                  setSubmitError('');
                  uploadQrInputRef.current?.click();
                }}
              >
                🔄 Retake / Choose Other
              </button>
            </div>
            <label style={{ fontSize: '11.5px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>Center Crop Focus:</span>
              <input
                type="range"
                min="35"
                max="100"
                step="5"
                value={cropZoomPct}
                onChange={(e) => setCropZoomPct(Number(e.target.value))}
                aria-label="QR Crop Percentage"
                style={{ flex: 1 }}
              />
            </label>
            <button
              type="button"
              className="doc-choose-file-btn"
              style={{ border: 'none', cursor: 'pointer', width: 'fit-content' }}
              disabled={verifying}
              onClick={handleSubmitCroppedQr}
            >
              ✂️ Verify Cropped QR
            </button>
          </div>
        )}

        {detectedBanner && (
          <div className="doc-success-alert" role="status" style={{ marginBottom: '8px' }}>
            <span>{detectedBanner}</span>
          </div>
        )}

        {verifying && (
          <div className="doc-info-notice" role="status">
            Analyzing document type and checking authenticity... ({SCAN_STAGE_LABELS[scanStage] || 'VERIFYING WITH ISSUER'})
          </div>
        )}

        {submitError && (
          <div className="doc-error-alert" role="alert" style={{ marginTop: '8px', display: 'grid', gap: '8px' }}>
            <span>{submitError}</span>
            <button type="button" className="doc-action-chip" style={{ width: 'fit-content' }} onClick={handleRetryScan}>
              🔄 Retry Scan
            </button>
          </div>
        )}

        {outcome && meta && (
          <div
            className={`qr-auth-result-card ${meta.cls || ''}`}
            role="status"
            style={{ marginTop: '10px', ...(meta.style || {}) }}
          >
            <div className="qr-auth-result-header">
              <strong>QR AUTHENTICATION RESULT</strong>
              <span className="qr-auth-result-pill">{meta.badge}</span>
            </div>

            <p className="qr-auth-result-headline">
              {meta.headline}
            </p>

            {outcome.message && outcome.message !== meta.headline && (
              <p className="qr-auth-result-submsg">{outcome.message}</p>
            )}

            <dl className="qr-auth-result-grid">
              {qrResultRows.map((row) => (
                <div key={row.label} className={`qr-auth-result-row ${row.isTerminal ? 'is-terminal' : ''}`}>
                  <dt>{row.label}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
              {(outcome.verificationStatus === 'VERIFIED' || outcome.verificationStatus === 'EXPIRED' || outcome.signatureValid) && outcome.holderName && (
                <div className="qr-auth-result-row">
                  <dt>Holder Name</dt>
                  <dd>{outcome.holderName}</dd>
                </div>
              )}
              {(outcome.licenceNumber || outcome.maskedReference) && (
                <div className="qr-auth-result-row">
                  <dt>Masked Reference</dt>
                  <dd>{outcome.licenceNumber || outcome.maskedReference}</dd>
                </div>
              )}
            </dl>

            <div className="qr-auth-result-actions">
              <button
                type="button"
                className="doc-action-chip"
                onClick={handleRetryScan}
              >
                🔄 Retry Scan
              </button>

              {typeof onSwitchMethod === 'function' && (outcome.universalDecision === 'PENDING' || outcome.universalDecision === 'UNSUPPORTED') && (
                <>
                  <button
                    type="button"
                    className="doc-action-chip"
                    onClick={() => {
                      stopCamera('idle');
                      onClose();
                      onSwitchMethod('NUMBER');
                    }}
                  >
                    Enter Licence Number Instead
                  </button>
                  <button
                    type="button"
                    className="doc-action-chip"
                    onClick={() => {
                      stopCamera('idle');
                      onClose();
                      onSwitchMethod('PHOTO_PDF');
                    }}
                  >
                    Upload Photo / PDF Instead
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
