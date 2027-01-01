import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Cpu,
  Gauge,
  Mic,
  MicOff,
  RotateCcw,
  Upload,
  X,
} from 'lucide-react';
import {
  CalibrationState,
  CentralCCalibrator,
} from '../core/pitchCalibration';
import { FollowEnginePreference } from '../core/types';
import { PitchProbeAdapter } from '../platform/audio';
import {
  DeviceAudioCapabilities,
  LocalModelFileProbeResult,
  NeuralProbeReport,
  NeuralWorkloadResult,
  buildStageBRecommendation,
  detectDeviceAudioCapabilities,
  probeLocalModelFile,
  runNeuralWorkerBenchmark,
} from '../platform/neuralProbe';

export interface JitMpeRealBenchResult {
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  backend: 'wasm-simd' | 'js';
  budgetMs: number;
  timedFrames: number;
  loadMs: number;
}

interface AudioLabModalProps {
  open: boolean;
  onClose: () => void;
  tuningCents: number;
  onChangeTuningCents: (cents: number) => void;
  followEnginePref: FollowEnginePreference;
  onChangeFollowEnginePref: (pref: FollowEnginePreference) => void;
  tunerInitialGain: number;
  isFollowing: boolean;
  onStopFollowing: () => Promise<void>;
}

type LabTab = 'tuner' | 'probe';

function copyTextFallback(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const AudioLabModal: React.FC<AudioLabModalProps> = ({
  open,
  onClose,
  tuningCents,
  onChangeTuningCents,
  followEnginePref,
  onChangeFollowEnginePref,
  tunerInitialGain,
  isFollowing,
  onStopFollowing,
}) => {
  // Keep all hooks unconditionally at the top before any early return
  const [tab, setTab] = useState<LabTab>('tuner');
  const [probingMic, setProbingMic] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const [calState, setCalState] = useState<CalibrationState>(() =>
    new CentralCCalibrator(tuningCents).getState()
  );

  const [caps, setCaps] = useState<DeviceAudioCapabilities | null>(null);
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchPct, setBenchPct] = useState(0);
  const [benchLabel, setBenchLabel] = useState('');
  const [benchError, setBenchError] = useState<string | null>(null);
  const [workloads, setWorkloads] = useState<NeuralWorkloadResult[]>([]);
  const [jitMpeReal, setJitMpeReal] = useState<JitMpeRealBenchResult | null>(null);
  const [localModel, setLocalModel] = useState<LocalModelFileProbeResult | null>(null);
  const [localModelLoading, setLocalModelLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const probeRef = useRef<PitchProbeAdapter | null>(null);
  const calibratorRef = useRef<CentralCCalibrator>(new CentralCCalibrator(tuningCents));
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onChangeTuningRef = useRef(onChangeTuningCents);
  onChangeTuningRef.current = onChangeTuningCents;

  const stopTunerMic = () => {
    probeRef.current?.stop();
    probeRef.current = null;
    setProbingMic(false);
    setCalState(calibratorRef.current.stop());
  };

  // Sync manual/external tuning changes into calibrator display
  useEffect(() => {
    if (!probingMic) {
      calibratorRef.current.setManualOffset(tuningCents);
      setCalState(calibratorRef.current.getState());
    }
  }, [tuningCents, probingMic]);

  // Detect device capabilities when opening modal on probe tab (or first open)
  useEffect(() => {
    if (!open) {
      stopTunerMic();
      return;
    }
    let active = true;
    detectDeviceAudioCapabilities(false)
      .then((res) => {
        if (active) setCaps(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open]);

  // Stop tuner mic when switching away from tuner tab
  useEffect(() => {
    if (tab !== 'tuner' && probingMic) {
      stopTunerMic();
    }
  }, [tab, probingMic]);

  // Guaranteed teardown on unmount
  useEffect(() => {
    return () => {
      probeRef.current?.stop();
      probeRef.current = null;
    };
  }, []);

  if (!open) return null;

  const handleClose = () => {
    stopTunerMic();
    onClose();
  };

  const handleToggleTuner = async () => {
    if (probingMic) {
      stopTunerMic();
      return;
    }
    setMicError(null);
    if (isFollowing) {
      await onStopFollowing();
    }

    try {
      calibratorRef.current = new CentralCCalibrator(tuningCents);
      setCalState(calibratorRef.current.start());

      const adapter = new PitchProbeAdapter();
      probeRef.current = adapter;
      let locked = false;

      await adapter.start(
        (reading) => {
          const next = calibratorRef.current.onReading(
            reading.levelDb,
            reading.frequencyHz,
            reading.confidence
          );
          setCalState(next);
          if (!locked && next.phase === 'ready' && next.hasCalibration) {
            locked = true;
            onChangeTuningRef.current(next.offsetCents);
          } else if (!locked && next.phase === 'ready' && Math.abs(next.offsetCents) < 0.5) {
            locked = true;
            onChangeTuningRef.current(0);
          }
        },
        { initialGain: tunerInitialGain }
      );
      setProbingMic(true);
    } catch (err) {
      probeRef.current?.stop();
      probeRef.current = null;
      setProbingMic(false);
      setMicError(err instanceof Error ? err.message : '无法开启麦克风进行校音');
    }
  };

  const handleResetTuning = () => {
    calibratorRef.current.reset();
    setCalState(calibratorRef.current.getState());
    onChangeTuningCents(0);
  };

  const runRealJitMpeBench = async (sampleRate: number): Promise<JitMpeRealBenchResult | null> => {
    if (typeof Worker === 'undefined') return null;
    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL('../platform/jitMpeWorker.ts', import.meta.url), {
        type: 'module',
      });
      const w = worker;
      return await new Promise<JitMpeRealBenchResult | null>((resolve) => {
        let loadMs = 0;
        let settled = false;
        const finish = (val: JitMpeRealBenchResult | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve(val);
        };
        const timer = window.setTimeout(() => finish(null), 12000);
        w.onerror = () => finish(null);
        w.onmessage = (
          ev: MessageEvent<
            | { type: 'ready'; loadMs: number; backend: 'wasm-simd' | 'js' }
            | { type: 'error'; message: string }
            | {
                type: 'benchmark_result';
                avgMs: number;
                p95Ms: number;
                maxMs: number;
                backend: 'wasm-simd' | 'js';
                budgetMs: number;
                timedFrames: number;
              }
          >
        ) => {
          const msg = ev.data;
          if (!msg) return;
          if (msg.type === 'ready') {
            loadMs = msg.loadMs;
            w.postMessage({ type: 'benchmark', frames: 20 });
            return;
          }
          if (msg.type === 'benchmark_result') {
            finish({
              avgMs: msg.avgMs,
              p95Ms: msg.p95Ms,
              maxMs: msg.maxMs,
              backend: msg.backend,
              budgetMs: msg.budgetMs,
              timedFrames: msg.timedFrames,
              loadMs,
            });
            return;
          }
          if (msg.type === 'error') {
            finish(null);
          }
        };
        const origin = window.location.origin;
        w.postMessage({
          type: 'init',
          modelUrl: new URL('/models/jit-mpe-s1.safetensors', origin).href,
          calibrationUrl: new URL('/models/jit-mpe-s1.calibration.json', origin).href,
          wasmUrl: new URL('/models/jit-mpe-kernel.wasm', origin).href,
          sampleRate: sampleRate || 48000,
          tuningCents,
        });
      });
    } catch {
      return null;
    } finally {
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
      }
    }
  };

  const handleRunBenchmark = async () => {
    setBenchError(null);
    setBenchRunning(true);
    setBenchPct(2);
    setBenchLabel('采集设备硬件能力…');
    try {
      const latestCaps = await detectDeviceAudioCapabilities(true);
      setCaps(latestCaps);
      const res = await runNeuralWorkerBenchmark((pct, label) => {
        setBenchPct(Math.round(pct * 0.78));
        setBenchLabel(label);
      });
      setWorkloads(res);
      setBenchPct(85);
      setBenchLabel('实测 JIT-MPE 88 键真模型（20 帧）…');
      const realBench = await runRealJitMpeBench(latestCaps.audioSampleRate || 48000);
      setJitMpeReal(realBench);
      setBenchPct(100);
    } catch (err) {
      setBenchError(err instanceof Error ? err.message : '算力测速失败');
    } finally {
      setBenchRunning(false);
    }
  };

  const handleModelFileChange = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    setLocalModelLoading(true);
    try {
      const res = await probeLocalModelFile(file);
      setLocalModel(res);
    } finally {
      setLocalModelLoading(false);
    }
  };

  const recommendation = caps ? buildStageBRecommendation(caps, workloads) : '';

  const handleCopyReport = async () => {
    if (!caps) return;
    const report: NeuralProbeReport & { jitMpeReal?: JitMpeRealBenchResult | null } = {
      capabilities: caps,
      workloads,
      jitMpeReal,
      localModel,
      recommendation,
    };
    const text = JSON.stringify(report, null, 2);
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      ok = copyTextFallback(text);
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    }
  };

  const needlePct = Math.max(
    4,
    Math.min(96, 50 + (Math.max(-50, Math.min(50, calState.centsDeviation || 0)) / 50) * 46)
  );
  const verdictBadge = (v: NeuralWorkloadResult['verdict']) => {
    if (v === 'pass') return { text: '流畅达标', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' };
    if (v === 'borderline') return { text: '临界偏紧', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/40' };
    return { text: '超时风险', cls: 'bg-rose-500/20 text-rose-300 border-rose-500/40' };
  };

  const capPill = (ok: boolean | null, yes = '支持', no = '不支持') => (
    <span
      className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
        ok === null
          ? 'bg-slate-800 text-slate-400'
          : ok
          ? 'bg-emerald-500/20 text-emerald-300'
          : 'bg-amber-500/20 text-amber-300'
      }`}
    >
      {ok === null ? '未检测' : ok ? yes : no}
    </span>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 backdrop-blur-sm p-4"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-xl max-h-[90dvh] overflow-y-auto rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl text-slate-100 flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Gauge className="w-5 h-5 text-amber-400" />
            <h2 className="text-base font-semibold">调音与设备 AI 测速</h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            aria-label="关闭"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-3 flex gap-2 border-b border-slate-800/80">
          <button
            type="button"
            onClick={() => setTab('tuner')}
            className={`px-3.5 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'tuner'
                ? 'border-amber-400 text-amber-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Activity className="w-4 h-4" />
            <span>钢琴校音</span>
            {tuningCents !== 0 && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 tabular-nums">
                {tuningCents > 0 ? `+${tuningCents}` : tuningCents}¢
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('probe')}
            className={`px-3.5 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              tab === 'probe'
                ? 'border-sky-400 text-sky-300'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <Cpu className="w-4 h-4" />
            <span>iPad AI 测速</span>
          </button>
        </div>

        <div className="p-5 space-y-4">
          {tab === 'tuner' ? (
            <>
              {/* Follow engine selector */}
              <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-200">跟谱识别引擎</span>
                  {isFollowing && (
                    <span className="text-[10px] text-amber-300">切换后下次开始跟弹生效</span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => onChangeFollowEnginePref('jit_mpe')}
                    className={`px-2.5 py-2 rounded-lg border text-left transition-colors ${
                      followEnginePref === 'jit_mpe'
                        ? 'bg-cyan-500/20 border-cyan-400/70 text-cyan-100 font-medium'
                        : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <div>JIT-MPE 88键 AI</div>
                    <div className="text-[10px] opacity-75">推荐 · WASM SIMD 低延迟</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeFollowEnginePref('chroma')}
                    className={`px-2.5 py-2 rounded-lg border text-left transition-colors ${
                      followEnginePref === 'chroma'
                        ? 'bg-amber-500/20 border-amber-400/70 text-amber-100 font-medium'
                        : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <div>Chroma DTW</div>
                    <div className="text-[10px] opacity-75">传统 12 音色兜底引擎</div>
                  </button>
                </div>
              </div>

              <p className="text-xs text-slate-400 leading-relaxed">
                老式真钢常整体偏低 10–25 音分。按住中央 C（C4）自动测出整琴偏差后，跟弹频谱会自动补偿（当前生效：
                <span className="text-amber-300 font-medium tabular-nums ml-1">
                  {tuningCents > 0 ? `+${tuningCents}` : tuningCents} 音分
                </span>
                ）。
              </p>

              {/* Live pitch meter */}
              <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4 space-y-3">
                <div className="flex items-baseline justify-between">
                  <div>
                    <div className="text-3xl font-bold tracking-tight tabular-nums text-slate-100">
                      {calState.isSounding && calState.noteName ? calState.noteName : '--'}
                    </div>
                    <div className="text-xs text-slate-400 tabular-nums mt-0.5">
                      {calState.isSounding && calState.frequencyHz > 0
                        ? `${calState.frequencyHz.toFixed(1)} Hz · 置信度 ${Math.round(calState.confidence * 100)}%`
                        : '等待弹奏中央 C（261.6 Hz）'}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-xs text-slate-400">当前补偿</div>
                    <div className="text-lg font-semibold text-amber-300 tabular-nums">
                      {tuningCents > 0 ? `+${tuningCents}` : tuningCents}¢
                    </div>
                  </div>
                </div>

                {/* Visual -50c .. 0 .. +50c gauge */}
                <div className="relative h-6 rounded-full bg-slate-800 overflow-hidden flex items-center">
                  <div className="absolute left-1/2 -translate-x-1/2 top-0 bottom-0 w-0.5 bg-emerald-400/70" />
                  <div
                    className={`absolute top-1 bottom-1 w-2 -translate-x-1/2 rounded-full transition-all duration-75 ${
                      calState.isSounding
                        ? Math.abs(calState.centsDeviation) <= 8
                          ? 'bg-emerald-400'
                          : 'bg-amber-400'
                        : 'bg-slate-600'
                    }`}
                    style={{ left: `${needlePct}%` }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-slate-500 tabular-nums">
                  <span>-50¢ 偏低</span>
                  <span>0¢ 标准</span>
                  <span>+50¢ 偏高</span>
                </div>

                {/* Collection progress */}
                {calState.phase === 'awaiting' && (
                  <div className="space-y-1">
                    <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-amber-400 transition-all duration-100"
                        style={{
                          width: `${Math.round((calState.collected / calState.referenceSamples) * 100)}%`,
                        }}
                      />
                    </div>
                    <div className="text-[11px] text-slate-300">
                      采样进度：{calState.collected} / {calState.referenceSamples}
                    </div>
                  </div>
                )}

                {calState.message && (
                  <div className="text-xs px-3 py-2 rounded-lg bg-slate-900 border border-slate-700/70 text-slate-200">
                    {calState.message}
                  </div>
                )}
                {micError && (
                  <div className="text-xs px-3 py-2 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300">
                    {micError}
                  </div>
                )}
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleToggleTuner()}
                  className={`flex-1 min-w-[160px] flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold transition-colors ${
                    probingMic
                      ? 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                      : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                  }`}
                >
                  {probingMic ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  <span>{probingMic ? '停止测音' : '开始中央 C 校准'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleResetTuning}
                  className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-sm bg-slate-800 text-slate-200 hover:bg-slate-700"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>重置 0¢</span>
                </button>
              </div>

              {/* Manual fine-tune slider */}
              <div className="rounded-xl bg-slate-950/50 border border-slate-800 p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">手动微调（A4 基准补偿）</span>
                  <span className="text-slate-200 font-mono tabular-nums">
                    {(440 * Math.pow(2, tuningCents / 1200)).toFixed(1)} Hz ({tuningCents > 0 ? `+${tuningCents}` : tuningCents}¢)
                  </span>
                </div>
                <input
                  type="range"
                  min={-60}
                  max={60}
                  step={1}
                  value={tuningCents}
                  onChange={(e) => onChangeTuningCents(Number(e.target.value))}
                  className="w-full accent-amber-400"
                />
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-slate-400 leading-relaxed">
                用于评估阶段 B（88 键神经网络听音）在本台设备 Safari 上的实时算力余量（每 128 ms 帧预算红线），纯本地计算、不下载大文件。
              </p>

              {/* Capabilities grid */}
              {caps && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">WASM SIMD</span>
                    {capPill(caps.wasmSimd)}
                  </div>
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">COOP/COEP</span>
                    {capPill(caps.crossOriginIsolated, '已隔离', '未开启')}
                  </div>
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">WebGPU</span>
                    {capPill(caps.webgpu)}
                  </div>
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">WebGL2</span>
                    {capPill(caps.webgl2)}
                  </div>
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">CPU 核心</span>
                    <span className="text-slate-200 font-mono tabular-nums">{caps.hardwareConcurrency || '-'}</span>
                  </div>
                  <div className="rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between">
                    <span className="text-slate-400">Web MIDI</span>
                    {capPill(caps.webMidi)}
                  </div>
                  <div className="col-span-2 sm:col-span-3 rounded-xl bg-slate-950/60 border border-slate-800 p-2.5 flex items-center justify-between gap-2">
                    <span className="text-slate-400 shrink-0">GPU / 存储 / 采样率</span>
                    <span className="text-[11px] text-slate-300 truncate text-right font-mono">
                      {caps.webglRenderer || 'unknown'} ·{' '}
                      {caps.storageQuotaMb !== null ? `${caps.storageQuotaMb}MB` : '-'} ·{' '}
                      {caps.audioSampleRate ? `${caps.audioSampleRate}Hz` : '点测速读取'}
                    </span>
                  </div>
                </div>
              )}

              {/* Run benchmark */}
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => void handleRunBenchmark()}
                  disabled={benchRunning}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold bg-sky-500 text-slate-950 hover:bg-sky-400 disabled:opacity-60"
                >
                  <Cpu className="w-4 h-4" />
                  <span>{benchRunning ? `测速中 ${benchPct}%…` : '开始真机算力测速（约 5 秒）'}</span>
                </button>
                {benchRunning && (
                  <div className="space-y-1">
                    <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-sky-400 transition-all duration-150"
                        style={{ width: `${benchPct}%` }}
                      />
                    </div>
                    <div className="text-[11px] text-slate-400">{benchLabel}</div>
                  </div>
                )}
                {benchError && (
                  <div className="text-xs px-3 py-2 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300">
                    {benchError}
                  </div>
                )}
              </div>

              {/* Real JIT-MPE System S benchmark card */}
              {jitMpeReal && (
                <div className="rounded-xl bg-cyan-500/10 border border-cyan-500/40 p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-cyan-100">
                        实测 JIT-MPE 88 键真模型（S-s1 · 0.4 MB）
                      </div>
                      <div className="text-[11px] text-cyan-200/80">
                        后端：{jitMpeReal.backend === 'wasm-simd' ? 'WASM SIMD128' : '纯 JS 回退'} · 载入 {jitMpeReal.loadMs} ms · {jitMpeReal.timedFrames} 帧实测
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] border whitespace-nowrap ${
                        jitMpeReal.p95Ms <= jitMpeReal.budgetMs
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : jitMpeReal.p95Ms <= jitMpeReal.budgetMs * 2
                            ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                            : 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                      }`}
                    >
                      {jitMpeReal.p95Ms <= jitMpeReal.budgetMs
                        ? '超实时'
                        : jitMpeReal.p95Ms <= jitMpeReal.budgetMs * 2
                          ? '40ms 可用'
                          : '偏慢建议回退'}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 text-[11px] tabular-nums">
                    <div className="rounded-lg bg-slate-950/70 p-1.5 text-center">
                      <div className="text-slate-500">均值</div>
                      <div className="font-semibold text-cyan-100">{jitMpeReal.avgMs} ms</div>
                    </div>
                    <div className="rounded-lg bg-slate-950/70 p-1.5 text-center">
                      <div className="text-slate-500">P95</div>
                      <div className="font-semibold text-cyan-100">{jitMpeReal.p95Ms} ms</div>
                    </div>
                    <div className="rounded-lg bg-slate-950/70 p-1.5 text-center">
                      <div className="text-slate-500">峰值</div>
                      <div className="font-semibold text-cyan-100">{jitMpeReal.maxMs} ms</div>
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    单帧预算红线：{jitMpeReal.budgetMs} ms/hop（每 2 帧聚合 40 ms 推送主线程）
                  </div>
                </div>
              )}

              {/* Workload result cards */}
              {workloads.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {workloads.map((w) => {
                    const badge = verdictBadge(w.verdict);
                    return (
                      <div
                        key={w.id}
                        className="rounded-xl bg-slate-950/70 border border-slate-800 p-3.5 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="text-xs font-semibold text-slate-100">{w.label}</div>
                            <div className="text-[11px] text-slate-400">
                              ~{w.approxModelMb} MB · {w.approxOpsLabel}
                            </div>
                          </div>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] border whitespace-nowrap ${badge.cls}`}>
                            {badge.text}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 text-[11px] tabular-nums">
                          <div className="rounded-lg bg-slate-900 p-1.5 text-center">
                            <div className="text-slate-500">均值</div>
                            <div className="font-semibold text-slate-100">{w.avgMs} ms</div>
                          </div>
                          <div className="rounded-lg bg-slate-900 p-1.5 text-center">
                            <div className="text-slate-500">P95</div>
                            <div className="font-semibold text-slate-100">{w.p95Ms} ms</div>
                          </div>
                          <div className="rounded-lg bg-slate-900 p-1.5 text-center">
                            <div className="text-slate-500">峰值</div>
                            <div className="font-semibold text-slate-100">{w.maxMs} ms</div>
                          </div>
                        </div>
                        <div className="text-[11px] text-slate-400 flex justify-between tabular-nums">
                          <span>RTF: {w.rtf}（红线 {w.budgetMs} ms）</span>
                          <span>UI 卡顿: {w.uiMaxFrameMs} ms</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Optional local model weight file probe */}
              <div className="rounded-xl bg-slate-950/50 border border-slate-800 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs text-slate-300">可选：验证真实模型文件加载与内存承载</div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={localModelLoading}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{localModelLoading ? '读取中…' : '选择 .tflite/.onnx'}</span>
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".tflite,.onnx"
                    className="hidden"
                    onChange={handleModelFileChange}
                  />
                </div>
                {localModel && (
                  <div
                    className={`text-[11px] px-2.5 py-1.5 rounded-lg border ${
                      localModel.ok
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                    }`}
                  >
                    {localModel.name}（{localModel.sizeMb} MB）· 耗时 {localModel.readMs} ms（
                    {localModel.throughputMbPerSec} MB/s）· {localModel.note}
                  </div>
                )}
              </div>

              {/* Recommendation + copy JSON */}
              {recommendation && (
                <div className="text-xs px-3.5 py-2.5 rounded-xl bg-sky-500/10 border border-sky-500/30 text-sky-100 leading-relaxed">
                  {recommendation}
                </div>
              )}

              <button
                type="button"
                onClick={() => void handleCopyReport()}
                disabled={!caps}
                className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium bg-slate-800 hover:bg-slate-700 text-slate-100 disabled:opacity-40"
              >
                {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                <span>{copied ? '已复制测速报告 JSON' : '一键复制测速报告 (JSON)'}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
