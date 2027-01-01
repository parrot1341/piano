export type TurnMode = 'single' | 'half' | 'spread';
export type UserRole = 'admin' | 'user';
export type Visibility = 'public' | 'private';
export type FollowMode = 'dtw' | 'energy_fallback';
export type MicSensitivity = 'low' | 'normal' | 'high';

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: UserRole;
  is_active: boolean;
  created_at: string;
}

export interface Score {
  id: number;
  title: string;
  composer: string;
  tags: string[];
  key_signature: string;
  difficulty: string;
  page_count: number;
  has_alignment_track: boolean;
  omr_status: 'pending' | 'processing' | 'ready' | 'failed' | 'manual_only' | 'cancelled' | string;
  omr_message: string;
  visibility: Visibility;
  uploaded_by: number | null;
  created_at: string;
  updated_at: string;
  in_my_library: boolean;
  preferred_turn_mode: TurnMode;
  last_page: number;
  pdf_url: string;
  align_pack_url?: string | null;
}

export interface ScoreCounts {
  mine: number;
  public: number;
}

export interface PageAnchor {
  page: number;
  start_frame: number;
  end_frame: number;
  start_measure: number;
  end_measure: number;
}

export interface AlignmentNoteEvent {
  frame: number;
  beat: number;
  measure: number;
  pitches: number[];
}

export interface AlignmentPack {
  version: number;
  score_id: number;
  source_type: string;
  hop_ms: number;
  total_frames: number;
  total_duration_sec: number;
  total_measures: number;
  page_count: number;
  page_anchors: PageAnchor[];
  chroma_frames: number[][];
  frame_measures: number[];
  frame_beats: number[];
  frame_onsets: number[];
  events?: AlignmentNoteEvent[] | null;
}

export interface SystemBox {
  system_index: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
  start_measure?: number | null;
  end_measure?: number | null;
  barlines?: number[] | null;
}

export interface PageLayout {
  page: number;
  source: 'detected' | 'manual' | 'fallback';
  systems: SystemBox[];
}

export const CURRENT_LAYOUT_VERSION = 4;

export interface ScoreLayout {
  score_id: number;
  layout_version?: number;
  page_count: number;
  pages: PageLayout[];
}

export interface OMRJob {
  id: number;
  score_id: number;
  status: string;
  progress: number;
  engine: string;
  error_message: string;
  created_at: string;
  updated_at: string;
}

/**
 * Standard alignment event emitted by ScoreFollower.
 * Reserved for future Phase 4 ScoringEngine (rhythm/pitch/tempo accuracy).
 */
export interface AlignmentEvent {
  ts_ms: number;
  measure_index: number;
  beat_offset: number;
  confidence: number;
  detected_chroma?: number[];
  global_frame?: number;
  matched_page?: number;
}

export type FollowEnginePreference = 'jit_mpe' | 'chroma';
export type AudioEngineKind = 'jit_mpe' | 'worklet' | 'analyser';

export interface AudioFrame {
  tsMs: number;
  rms: number;
  chroma: number[]; // length 12, pitch classes C..B normalized to 0..1 (L2)
  onset?: number;   // normalized spectral flux or neural onset weight [0, 1]
  pitchProbs?: number[]; // optional 88-key MIDI 21..108 presence probs [0, 1]
  onsetProbs?: number[]; // optional 88-key MIDI 21..108 onset probs [0, 1]
  hopMs?: number;        // hop interval in ms (80 for chroma, 40 for JIT-MPE)
  inferMs?: number;      // per-hop neural inference wall time in ms
}

export interface HalfPageView {
  topPage: number;
  bottomPage: number;
  /** True when the upper half already previews the next page */
  isPreTurned: boolean;
  /** Visual split line ratio (0..1) */
  splitRatio: number;
}

export type ExternalSourceType = 'mutopia' | 'url';
export type ExternalAlignKind = 'midi' | 'midi_zip' | 'musicxml' | 'json' | 'none';

export interface ExternalSearchItem {
  source: ExternalSourceType;
  external_id: string;
  title: string;
  composer: string;
  opus: string;
  instrument: string;
  style: string;
  pdf_url: string;
  align_url?: string | null;
  align_kind: ExternalAlignKind;
  info_url: string;
  already_imported_score_id?: number | null;
}

export interface ExternalSearchResponse {
  source: ExternalSourceType;
  query: string;
  items: ExternalSearchItem[];
}

export interface ExternalImportResponse {
  score: Score;
  deduplicated: boolean;
  align_status: 'ready' | 'none' | 'failed';
  message: string;
}

export interface OfflineScoreCacheInfo {
  pdfCached: boolean;
  alignCached: boolean;
  layoutCached: boolean;
}

export interface OfflineStorageSummary {
  persisted: boolean;
  usageBytes?: number;
  quotaBytes?: number;
}

export interface OfflineLibraryPrefPatch {
  last_page?: number;
  preferred_turn_mode?: TurnMode;
}

export type OfflineSyncItem =
  | {
      id: string;
      kind: 'library_pref';
      score_id: number;
      patch: OfflineLibraryPrefPatch;
      queuedAt: number;
    }
  | {
      id: string;
      kind: 'practice_session';
      payload: {
        score_id: number;
        duration_seconds: number;
        alignment_events: AlignmentEvent[];
        metrics_json?: Record<string, unknown>;
      };
      queuedAt: number;
    };

export type OverlayMode = 'off' | 'staff' | 'dual';

export interface BookInboxFile {
  filename: string;
  size_bytes: number;
  modified_at: string;
}

export interface BookPieceCandidate {
  id: string;
  title: string;
  composer: string;
  key_signature: string;
  start_page: number;
  end_page: number;
  include: boolean;
  is_front_matter: boolean;
  confidence: number;
  reason: string;
}

export interface BookAnalyzeResponse {
  session_id: string;
  source_type: 'inbox' | 'upload';
  source_name: string;
  page_count: number;
  detected_method: 'pdf_outline' | 'text_layout_heuristic' | 'manual_fallback';
  pieces: BookPieceCandidate[];
}

export interface BookCommitPiecePayload {
  title: string;
  composer: string;
  key_signature: string;
  tags?: string | string[] | null;
  start_page: number;
  end_page: number;
}

export interface BookCommitResponse {
  created_count: number;
  scores: Score[];
  message: string;
}

export interface BatchSubdirInfo {
  name: string;
  rel_path: string;
  pdf_count: number;
  align_count: number;
  total_bytes: number;
  modified_at: string;
}

export interface BatchDirectoryInfo {
  display_path: string;
  total_pdf_count: number;
  total_align_count: number;
  root_pdf_count: number;
  root_align_count: number;
  subdirs: BatchSubdirInfo[];
  zip_files: BookInboxFile[];
}

export interface BatchCandidateItem {
  item_id: string;
  rel_path: string;
  title: string;
  detected_pdf_title: string;
  title_source: 'filename' | 'pdf_text' | 'pdf_meta';
  composer: string;
  key_signature: string;
  difficulty: string;
  tags: string[];
  page_count: number;
  pdf_size_bytes: number;
  paired_align_name?: string | null;
  duplicate_score_id?: number | null;
  duplicate_reason: string;
  include: boolean;
  recognition_note: string;
}

export interface BatchAnalyzeResponse {
  session_id: string;
  source_type: 'files' | 'zip' | 'directory' | 'directory_zip';
  source_label: string;
  suggested_batch_tag: string;
  items: BatchCandidateItem[];
  skipped_files: string[];
  total_pdf_count: number;
  paired_align_count: number;
  duplicate_count: number;
}

export interface BatchCommitItemPayload {
  item_id: string;
  title: string;
  composer: string;
  key_signature: string;
  difficulty: string;
  tags?: string | string[] | null;
}

export interface BatchCommitFailedItem {
  item_id: string;
  title: string;
  error: string;
}

export interface BatchCommitResponse {
  created_count: number;
  align_ready_count: number;
  failed_items: BatchCommitFailedItem[];
  scores: Score[];
  message: string;
}

export interface BatchScoreSkippedItem {
  score_id: number;
  reason: string;
}

export interface BatchScoreActionResponse {
  succeeded_ids: number[];
  skipped: BatchScoreSkippedItem[];
  message: string;
}

export interface OMRMissingModel {
  key: string;
  filename: string;
  zip_name: string;
  url: string;
}

export interface OMRHealthInfo {
  configured: boolean;
  available: boolean;
  service_status?: string;
  engine: string;
  detail: string;
  onnxruntime_installed?: boolean;
  models_dir?: string;
  models_ready?: boolean;
  models_present?: number;
  models_total?: number;
  missing_models?: OMRMissingModel[];
  busy?: boolean;
  stage?: string;
  current_task?: string;
  last_detail?: string;
  elapsed_sec?: number;
}

export type OmrEngineChoice = 'auto' | 'homr' | 'audiveris';

export interface VlmStatusInfo {
  enabled: boolean;
  configured: boolean;
  model: string;
  api_url: string;
}

export interface VlmRepairResponse {
  ok: boolean;
  empty_measures: number[];
  patched_measures: number;
  remaining_empty_measures: number[];
  message: string;
  score: Score;
}

export interface OMRDiagnosticsResponse {
  omr_service_url: string;
  audiveris_service_url?: string;
  omr_primary_engine?: string;
  omr_timeout_sec: number;
  pdftoppm_available: boolean;
  health: OMRHealthInfo;
  audiveris_health?: OMRHealthInfo | null;
  vlm?: VlmStatusInfo;
  backend_logs: string[];
  omr_service_logs: string[];
  omr_service_error: string;
  audiveris_service_logs?: string[];
  audiveris_service_error?: string;
}

export interface OMRCancelResponse {
  ok: boolean;
  cancelled_jobs: number;
  cancelled_score_ids?: number[];
  stopped_active_process: boolean;
  message: string;
}

export interface PracticeTopScore {
  score_id: number;
  title: string;
  composer: string;
  session_count: number;
  total_duration_seconds: number;
  last_practiced_at: string;
}

export interface PracticeRecentSession {
  id: number;
  score_id: number;
  score_title: string;
  composer: string;
  started_at: string;
  ended_at?: string | null;
  duration_seconds: number;
  xp?: number;
  metrics: Record<string, unknown>;
  user_id?: number | null;
  username?: string;
  user_display_name?: string;
}

export interface PracticeUserOverview {
  user_id: number;
  username: string;
  display_name: string;
  is_active: boolean;
  total_sessions: number;
  total_duration_seconds: number;
  today_duration_seconds: number;
  today_sessions: number;
  last_7_days_duration_seconds: number;
  last_7_days_sessions: number;
  streak_days: number;
  practiced_today: boolean;
  streak_status: 'active_today' | 'rest_today' | 'at_risk' | 'broken';
  level: number;
  level_title: string;
  total_xp: number;
  last_practiced_at: string;
}

export interface PracticeDayBucket {
  date: string;
  weekday_label: string;
  duration_seconds: number;
  sessions: number;
  xp: number;
  active: boolean;
  goal_met: boolean;
  is_today: boolean;
  day_status?: 'practiced' | 'frozen' | 'rest_day' | 'today_pending' | 'missed' | string;
}

export interface PracticeHeatmapDay {
  date: string;
  weekday_label: string;
  duration_seconds: number;
  sessions: number;
  level: number;
  is_today: boolean;
  day_status?: 'practiced' | 'frozen' | 'rest_day' | 'today_pending' | 'missed' | string;
}

export interface StreakProtection {
  rest_weekdays: number[];
  max_rest_weekdays: number;
  freeze_cards_available: number;
  freeze_cards_max: number;
  freeze_cards_used_total: number;
  xp_per_freeze_card: number;
  xp_to_next_freeze_card: number;
  today_is_rest_day: boolean;
  frozen_dates: string[];
}

export interface PracticeXpInfo {
  total_xp: number;
  today_xp: number;
  last_7_days_xp: number;
  level: number;
  level_title: string;
  current_level_xp: number;
  next_level_xp: number | null;
  progress_pct: number;
}

export interface PracticeAchievement {
  key: string;
  title: string;
  description: string;
  icon: string;
  unlocked: boolean;
  current: number;
  target: number;
  progress_pct: number;
}

export interface PracticeSummary {
  scope_mode?: 'self' | 'all_other_users' | 'single_user';
  target_user_id?: number | null;
  target_username?: string;
  target_display_name?: string;
  other_users?: PracticeUserOverview[];
  total_sessions: number;
  total_duration_seconds: number;
  unique_scores_count: number;
  last_7_days_duration_seconds: number;
  last_7_days_sessions: number;
  streak_days: number;
  practiced_today: boolean;
  streak_status: 'active_today' | 'rest_today' | 'at_risk' | 'broken';
  longest_streak_days: number;
  total_practice_days: number;
  daily_goal_minutes: number;
  daily_goal_seconds: number;
  today_duration_seconds: number;
  today_sessions: number;
  today_goal_pct: number;
  today_goal_met: boolean;
  streak_protection?: StreakProtection;
  xp: PracticeXpInfo;
  last_7_days: PracticeDayBucket[];
  heatmap_28d: PracticeHeatmapDay[];
  achievements: PracticeAchievement[];
  top_scores: PracticeTopScore[];
  recent_sessions: PracticeRecentSession[];
}

export type MetronomeMode = 'audio_visual' | 'visual_only' | 'count_in_then_visual';

export interface MetronomeSetting {
  bpm: number;
  time_sig_num: 2 | 3 | 4 | 6;
  time_sig_den: 4 | 8;
  count_in_bars: 0 | 1 | 2;
  metronome_mode: MetronomeMode;
}

export interface MetronomeBeatEvent {
  beatIndex: number;
  beatInBar: number;
  beatsPerBar: number;
  isDownbeat: boolean;
  isCountIn: boolean;
  audioPlayed: boolean;
  seq: number;
}

export type PedalSpaceMode = 'toggle_follow' | 'next_page';

export type BackupType = 'full' | 'user_data' | 'score_omr';

export interface BackupLiveStats {
  users: number;
  scores: number;
  user_library: number;
  omr_jobs: number;
  practice_sessions: number;
  user_score_settings?: number;
  user_streak_settings?: number;
  pdf_files: number;
  pdf_bytes: number;
  musicxml_files: number;
  midi_and_other_align_files: number;
  align_packs: number;
  layouts: number;
  align_bytes: number;
}

export interface BackupFileItem {
  filename: string;
  size_bytes: number;
  created_at: string;
  backup_type: 'full' | 'user_data' | 'score_omr' | 'data_only' | 'pre_restore' | 'unknown' | string;
  include_pdfs: boolean;
  valid: boolean;
  counts: Record<string, number>;
}

export interface BackupOverview {
  live_stats: BackupLiveStats;
  backups: BackupFileItem[];
  backups_dir_display: string;
}

export interface BackupRestoreResponse {
  ok: boolean;
  backup_type?: string;
  safety_backup_filename: string | null;
  restored_users: number;
  restored_scores: number;
  restored_user_library: number;
  restored_omr_jobs: number;
  restored_practice_sessions: number;
  restored_user_score_settings?: number;
  restored_user_streak_settings?: number;
  skipped_unmatched_scores?: number;
  restored_pdf_files: number;
  restored_align_files: number;
  restored_external_sources: boolean;
  message: string;
}

export interface BackupTask {
  task_id: string;
  kind: 'backup' | 'restore';
  backup_type: string;
  status: 'running' | 'done' | 'failed';
  stage: string;
  current: number;
  total: number;
  percent: number;
  message: string;
  started_at: string;
  finished_at: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface TransferProgress {
  loaded: number;
  total: number;
  percent: number | null;
}

export interface PersonalRestoreResponse {
  ok: boolean;
  library_added: number;
  library_updated: number;
  library_skipped_missing_score: number;
  sessions_added: number;
  sessions_skipped_duplicate: number;
  sessions_skipped_missing_score: number;
  daily_goal_minutes: number | null;
  message: string;
}
