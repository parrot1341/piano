import React, { useEffect, useRef, useState } from 'react';
import {
  Search,
  Upload,
  Star,
  Trash2,
  RefreshCw,
  LogOut,
  Users,
  X,
  BookOpen,
  Globe,
  Shield,
  Music,
  Link2,
  Download,
  ExternalLink,
  Loader2,
  WifiOff,
  HardDrive,
  CloudDownload,
  FolderOpen,
  FileArchive,
  Files,
  Layers,
  CheckSquare,
  ListChecks,
  Square,
  Copy,
  Check,
  CircleStop,
  KeyRound,
  Sparkles,
  BarChart3,
  Clock,
} from 'lucide-react';
import { api } from '../api/client';
import {
  formatBytesHuman,
  formatDurationHuman,
  invertVisibleScoreSelection,
  pruneSelectedScoreIds,
  toggleSelectedScoreId,
} from '../core/offlineLogic';
import {
  BatchAnalyzeResponse,
  BatchDirectoryInfo,
  BookAnalyzeResponse,
  BookInboxFile,
  ExternalSearchItem,
  OMRDiagnosticsResponse,
  OMRJob,
  OmrEngineChoice,
  OfflineScoreCacheInfo,
  OfflineStorageSummary,
  PracticeSummary,
  Score,
  ScoreCounts,
  User,
  Visibility,
} from '../core/types';
import { removeScoreFromOfflineCache } from '../platform/offlineCache';
import { deleteCachedScore } from '../platform/offlineStore';

interface LibraryDrawerProps {
  open: boolean;
  onClose: () => void;
  user: User | null;
  activeScoreId: number | null;
  scores: Score[];
  scopeCounts: ScoreCounts;
  scope: 'mine' | 'public' | 'all';
  searchQuery: string;
  onScopeChange: (s: 'mine' | 'public' | 'all') => void;
  onSearchChange: (q: string) => void;
  onSelectScore: (score: Score) => void;
  onRefreshScores: () => Promise<void>;
  onScoreUpdated?: (score: Score) => void;
  onAuthChange: (user: User | null, token?: string | null) => void;
  isOffline: boolean;
  cachedScoresMap: Record<number, OfflineScoreCacheInfo>;
  cachingScoreId: number | null;
  batchCachingText: string | null;
  storageSummary: OfflineStorageSummary | null;
  pendingSyncCount: number;
  onCacheScore: (score: Score) => Promise<void>;
  onCacheScores: (scores: Score[]) => Promise<void>;
  onRemoveCachedScore: (score: Score) => Promise<void>;
  onRemoveCachedScores: (scores: Score[]) => Promise<void>;
  onCacheVisibleScores: () => Promise<void>;
  onScoresDeleted: (deletedIds: number[]) => void;
  onNotify?: (msg: string) => void;
  onRetryOnline: () => Promise<void>;
  onOpenBookSplitter: (analysis: BookAnalyzeResponse) => void;
  onOpenBatchImport: (analysis: BatchAnalyzeResponse) => void;
}

type DrawerTab = 'library' | 'practice' | 'import' | 'admin';
type ImportMode = 'local' | 'batch' | 'book' | 'mutopia' | 'url';

const MUTOPIA_QUICK_PICKS = ['Elise', 'BWV 846', 'Chopin', 'Moonlight'];

export const LibraryDrawer: React.FC<LibraryDrawerProps> = ({
  open,
  onClose,
  user,
  activeScoreId,
  scores,
  scopeCounts,
  scope,
  searchQuery,
  onScopeChange,
  onSearchChange,
  onSelectScore,
  onRefreshScores,
  onScoreUpdated,
  onAuthChange,
  isOffline,
  cachedScoresMap,
  cachingScoreId,
  batchCachingText,
  storageSummary,
  pendingSyncCount,
  onCacheScore,
  onCacheScores,
  onRemoveCachedScore,
  onRemoveCachedScores,
  onCacheVisibleScores,
  onScoresDeleted,
  onNotify,
  onRetryOnline,
  onOpenBookSplitter,
  onOpenBatchImport,
}) => {
  const [tab, setTab] = useState<DrawerTab>('library');
  const [importMode, setImportMode] = useState<ImportMode>('local');
  const [alignBusyId, setAlignBusyId] = useState<number | null>(null);
  const [alignFeedback, setAlignFeedback] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [batchActionBusy, setBatchActionBusy] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  // Upload state
  const [title, setTitle] = useState('');
  const [composer, setComposer] = useState('');
  const [tags, setTags] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [alignFile, setAlignFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [importMsg, setImportMsg] = useState<string | null>(null);

  // Batch import state
  const [batchFiles, setBatchFiles] = useState<File[]>([]);
  const [batchZipFile, setBatchZipFile] = useState<File | null>(null);
  const [batchDirInfo, setBatchDirInfo] = useState<BatchDirectoryInfo | null>(null);
  const [batchDirLoading, setBatchDirLoading] = useState(false);
  const [batchBusy, setBatchBusy] = useState<string | null>(null);
  const [batchMsg, setBatchMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Songbook splitter state
  const [inboxFiles, setInboxFiles] = useState<BookInboxFile[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [bookPdfFile, setBookPdfFile] = useState<File | null>(null);
  const [bookAnalyzing, setBookAnalyzing] = useState<string | null>(null);
  const [bookMsg, setBookMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Mutopia search & import state
  const [mutopiaQuery, setMutopiaQuery] = useState('');
  const [mutopiaSearching, setMutopiaSearching] = useState(false);
  const [mutopiaItems, setMutopiaItems] = useState<ExternalSearchItem[]>([]);
  const [mutopiaSearched, setMutopiaSearched] = useState(false);
  const [mutopiaImportingId, setMutopiaImportingId] = useState<string | null>(null);
  const [mutopiaMsg, setMutopiaMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Direct URL import state
  const [urlPdf, setUrlPdf] = useState('');
  const [urlAlign, setUrlAlign] = useState('');
  const [urlTitle, setUrlTitle] = useState('');
  const [urlComposer, setUrlComposer] = useState('');
  const [urlTags, setUrlTags] = useState('');
  const [urlImporting, setUrlImporting] = useState(false);
  const [urlMsg, setUrlMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Admin state
  const [adminUsers, setAdminUsers] = useState<User[]>([]);
  const [adminJobs, setAdminJobs] = useState<OMRJob[]>([]);
  const [adminOmrDiag, setAdminOmrDiag] = useState<OMRDiagnosticsResponse | null>(null);
  const [adminDiagLoading, setAdminDiagLoading] = useState(false);
  const [adminModelSyncing, setAdminModelSyncing] = useState(false);
  const [adminLogSource, setAdminLogSource] = useState<'omr' | 'audiveris' | 'backend'>('omr');
  const [adminSyncMsg, setAdminSyncMsg] = useState<string | null>(null);
  const [adminLogCopied, setAdminLogCopied] = useState(false);
  const [omrCancellingKey, setOmrCancellingKey] = useState<string | null>(null);
  const adminLogTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Dual-engine override & standalone VLM repair state
  const [retryEngine, setRetryEngine] = useState<OmrEngineChoice>('auto');
  const [vlmRepairBusyId, setVlmRepairBusyId] = useState<number | null>(null);

  // Self password change state
  const [pwFormOpen, setPwFormOpen] = useState(false);
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Admin reset-user-password state
  const [adminResetUserId, setAdminResetUserId] = useState<number | null>(null);
  const [adminResetPassword, setAdminResetPassword] = useState('');
  const [adminResetBusy, setAdminResetBusy] = useState(false);
  const [adminUserMsg, setAdminUserMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  // Practice statistics tab state
  const [practiceSummary, setPracticeSummary] = useState<PracticeSummary | null>(null);
  const [practiceLoading, setPracticeLoading] = useState(false);
  const [practiceError, setPracticeError] = useState<string | null>(null);

  const handleCopyAdminLogs = async () => {
    const lines =
      adminLogSource === 'omr'
        ? adminOmrDiag?.omr_service_logs ?? []
        : adminLogSource === 'audiveris'
          ? adminOmrDiag?.audiveris_service_logs ?? []
          : adminOmrDiag?.backend_logs ?? [];
    const text = lines.join('\n');
    if (!text) return;

    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      const el = adminLogTextareaRef.current;
      if (el) {
        const prevStart = el.selectionStart;
        const prevEnd = el.selectionEnd;
        el.focus();
        el.select();
        el.setSelectionRange(0, text.length);
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        }
        try {
          el.setSelectionRange(prevStart, prevEnd);
        } catch {
          // ignore
        }
      } else {
        const tmp = document.createElement('textarea');
        tmp.value = text;
        tmp.setAttribute('readonly', '');
        tmp.style.position = 'fixed';
        tmp.style.left = '-9999px';
        document.body.appendChild(tmp);
        tmp.select();
        tmp.setSelectionRange(0, text.length);
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        }
        document.body.removeChild(tmp);
      }
    }

    if (copied) {
      setAdminLogCopied(true);
      window.setTimeout(() => setAdminLogCopied(false), 2000);
    }
  };

  const loadBookInbox = async () => {
    setInboxLoading(true);
    setBookMsg(null);
    try {
      const files = await api.listBookInbox();
      setInboxFiles(files);
    } catch (err) {
      setBookMsg({
        text: err instanceof Error ? err.message : '读取 inbox 目录失败',
        isError: true,
      });
    } finally {
      setInboxLoading(false);
    }
  };

  const loadBatchDirectory = async () => {
    setBatchDirLoading(true);
    setBatchMsg(null);
    try {
      const info = await api.getBatchDirectory();
      setBatchDirInfo(info);
    } catch (err) {
      setBatchMsg({
        text: err instanceof Error ? err.message : '读取 batch_import 目录失败',
        isError: true,
      });
    } finally {
      setBatchDirLoading(false);
    }
  };

  const loadAdminOmrDiagnostics = async (silent = false) => {
    if (!silent) setAdminDiagLoading(true);
    try {
      const diag = await api.adminGetOmrDiagnostics(80);
      setAdminOmrDiag(diag);
    } catch (err) {
      if (!silent) {
        setAdminSyncMsg(err instanceof Error ? err.message : '获取 OMR 监控日志失败');
      }
    } finally {
      if (!silent) setAdminDiagLoading(false);
    }
  };

  const handleSyncOmrModels = async (download: boolean) => {
    setAdminModelSyncing(true);
    setAdminSyncMsg(null);
    try {
      const res = await api.adminSyncOmrModels(download);
      const present = Number(res.models_present ?? 0);
      const total = Number(res.models_total ?? 0);
      const ready = Boolean(res.models_ready);
      const errors = Array.isArray(res.errors) ? (res.errors as string[]) : [];
      if (ready) {
        setAdminSyncMsg(`权重已全部就绪 (${present}/${total})`);
      } else {
        const suffix = errors.length > 0 ? `：${errors[0]}` : '';
        setAdminSyncMsg(`当前权重 ${present}/${total}，仍有缺失${suffix}`);
      }
      await loadAdminOmrDiagnostics(true);
    } catch (err) {
      setAdminSyncMsg(err instanceof Error ? err.message : '同步模型权重失败');
    } finally {
      setAdminModelSyncing(false);
    }
  };

  const loadPracticeSummary = async () => {
    setPracticeLoading(true);
    setPracticeError(null);
    try {
      const data = await api.getPracticeSummary();
      setPracticeSummary(data);
    } catch (err) {
      setPracticeError(err instanceof Error ? err.message : '读取练琴统计失败');
    } finally {
      setPracticeLoading(false);
    }
  };

  useEffect(() => {
    if (open && tab === 'admin' && user?.role === 'admin' && !isOffline) {
      api.adminListUsers().then(setAdminUsers).catch(() => {});
      api.adminListOmrJobs().then(setAdminJobs).catch(() => {});
      void loadAdminOmrDiagnostics();
    }
  }, [open, tab, user, isOffline]);

  useEffect(() => {
    if (open && tab === 'practice' && user && !isOffline) {
      void loadPracticeSummary();
    }
  }, [open, tab, user, isOffline]);

  useEffect(() => {
    if (!user && (tab === 'practice' || tab === 'admin')) {
      setTab('library');
      setPwFormOpen(false);
      setPwMsg(null);
    } else if (user && user.role !== 'admin' && tab === 'admin') {
      setTab('library');
    }
  }, [user, tab]);

  const adminHasActiveOmr =
    open &&
    tab === 'admin' &&
    user?.role === 'admin' &&
    !isOffline &&
    (Boolean(adminOmrDiag?.health?.busy) ||
      Boolean(adminOmrDiag?.audiveris_health?.busy) ||
      adminJobs.some((j) => j.status === 'pending' || j.status === 'processing'));

  useEffect(() => {
    if (!adminHasActiveOmr) return;
    const timer = window.setInterval(() => {
      api.adminListOmrJobs().then(setAdminJobs).catch(() => {});
      void loadAdminOmrDiagnostics(true);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [adminHasActiveOmr]);

  useEffect(() => {
    if (open && tab === 'import' && importMode === 'book' && user && !isOffline) {
      void loadBookInbox();
    }
    if (open && tab === 'import' && importMode === 'batch' && user && !isOffline) {
      void loadBatchDirectory();
    }
  }, [open, tab, importMode, user, isOffline]);

  useEffect(() => {
    if (tab !== 'library') {
      setSelectMode(false);
      setSelectedIds([]);
    }
  }, [tab]);

  const hasActiveOmrJobs =
    open &&
    tab === 'library' &&
    !isOffline &&
    scores.some((s) => s.omr_status === 'pending' || s.omr_status === 'processing');

  useEffect(() => {
    if (!hasActiveOmrJobs) return;
    const timer = window.setInterval(() => {
      void onRefreshScores();
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasActiveOmrJobs, onRefreshScores]);

  const handleAnalyzeBatchFiles = async (e: React.FormEvent) => {
    e.preventDefault();
    if (batchFiles.length === 0) {
      setBatchMsg({ text: '请先选择至少一个 PDF 乐谱文件', isError: true });
      return;
    }
    setBatchBusy('__files__');
    setBatchMsg(null);
    try {
      const res = await api.analyzeBatchFiles(batchFiles);
      setBatchFiles([]);
      onOpenBatchImport(res);
    } catch (err) {
      setBatchMsg({
        text: err instanceof Error ? err.message : '多文件批量识别失败',
        isError: true,
      });
    } finally {
      setBatchBusy(null);
    }
  };

  const handleAnalyzeBatchZip = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!batchZipFile) {
      setBatchMsg({ text: '请先选择 .zip 压缩包', isError: true });
      return;
    }
    setBatchBusy('__zip__');
    setBatchMsg(null);
    try {
      const res = await api.analyzeBatchZip(batchZipFile);
      setBatchZipFile(null);
      onOpenBatchImport(res);
    } catch (err) {
      setBatchMsg({
        text: err instanceof Error ? err.message : 'ZIP 上传识别失败',
        isError: true,
      });
    } finally {
      setBatchBusy(null);
    }
  };

  const handleAnalyzeBatchDir = async (payload: { subdir?: string; zip_filename?: string | null }, busyKey: string) => {
    setBatchBusy(busyKey);
    setBatchMsg(null);
    try {
      const res = await api.analyzeBatchDirectory(payload);
      onOpenBatchImport(res);
    } catch (err) {
      setBatchMsg({
        text: err instanceof Error ? err.message : '目录扫描识别失败',
        isError: true,
      });
    } finally {
      setBatchBusy(null);
    }
  };

  const handleAnalyzeInboxBook = async (filename: string) => {
    setBookAnalyzing(filename);
    setBookMsg(null);
    try {
      const res = await api.analyzeInboxBook(filename);
      onOpenBookSplitter(res);
    } catch (err) {
      setBookMsg({
        text: err instanceof Error ? err.message : '曲集分析失败',
        isError: true,
      });
    } finally {
      setBookAnalyzing(null);
    }
  };

  const handleAnalyzeUploadedBook = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bookPdfFile) {
      setBookMsg({ text: '请先选择需要拆分的曲集 PDF 文件', isError: true });
      return;
    }
    setBookAnalyzing('__upload__');
    setBookMsg(null);
    try {
      const res = await api.analyzeUploadedBook(bookPdfFile);
      setBookPdfFile(null);
      onOpenBookSplitter(res);
    } catch (err) {
      setBookMsg({
        text: err instanceof Error ? err.message : '上传分析失败',
        isError: true,
      });
    } finally {
      setBookAnalyzing(null);
    }
  };

  if (!open) return null;

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res =
        authMode === 'login'
          ? await api.login(username, password)
          : await api.register(username, password, displayName);
      onAuthChange(res.user, res.access_token);
      setPassword('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '操作失败');
    }
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdfFile || !title.trim()) {
      setImportMsg('请填写曲名并选择 PDF 扫描乐谱');
      return;
    }
    setUploading(true);
    setImportMsg(null);
    try {
      const created = await api.uploadScore({
        title: title.trim(),
        composer: composer.trim(),
        tags: tags.trim(),
        key_signature: '',
        difficulty: '',
        visibility,
        add_to_library: true,
        pdf_file: pdfFile,
        align_file: alignFile,
      });
      setTitle('');
      setComposer('');
      setTags('');
      setPdfFile(null);
      setAlignFile(null);
      setImportMsg(`已导入《${created.title}》，后台识别任务已启动`);
      await onRefreshScores();
      onSelectScore(created);
      setTab('library');
    } catch (err) {
      setImportMsg(err instanceof Error ? err.message : '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const runMutopiaSearch = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed) {
      setMutopiaMsg({ text: '请输入曲名、作曲家或作品号（如 Elise、BWV 846、Chopin）', isError: true });
      return;
    }
    setMutopiaQuery(trimmed);
    setMutopiaSearching(true);
    setMutopiaMsg(null);
    try {
      const res = await api.searchExternalScores(trimmed, 'mutopia', 15);
      setMutopiaItems(res.items);
      setMutopiaSearched(true);
      if (res.items.length === 0) {
        setMutopiaMsg({ text: `未在 Mutopia 钢琴曲库中找到与“${trimmed}”匹配的作品` });
      }
    } catch (err) {
      setMutopiaMsg({
        text: err instanceof Error ? err.message : '搜索失败，请检查 NAS 网络或代理配置',
        isError: true,
      });
    } finally {
      setMutopiaSearching(false);
    }
  };

  const handleMutopiaImport = async (item: ExternalSearchItem) => {
    setMutopiaImportingId(item.external_id);
    setMutopiaMsg(null);
    try {
      const res = await api.importExternalScore({
        source: 'mutopia',
        external_id: item.external_id,
        pdf_url: item.pdf_url,
        align_url: item.align_url ?? null,
        title: item.title,
        composer: item.composer,
        tags: item.style ? [item.style, 'Mutopia'] : ['Mutopia'],
        visibility,
        add_to_library: true,
      });
      setMutopiaItems((prev) =>
        prev.map((x) =>
          x.external_id === item.external_id
            ? { ...x, already_imported_score_id: res.score.id }
            : x
        )
      );
      setMutopiaMsg({ text: res.message, isError: res.align_status === 'failed' });
      await onRefreshScores();
      onSelectScore(res.score);
      if (res.align_status !== 'failed') {
        setTab('library');
      }
    } catch (err) {
      setMutopiaMsg({
        text: err instanceof Error ? err.message : '导入失败',
        isError: true,
      });
    } finally {
      setMutopiaImportingId(null);
    }
  };

  const handleUrlImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlPdf.trim()) {
      setUrlMsg({ text: '请填写 PDF 直链 URL', isError: true });
      return;
    }
    setUrlImporting(true);
    setUrlMsg(null);
    try {
      const res = await api.importExternalScore({
        source: 'url',
        pdf_url: urlPdf.trim(),
        align_url: urlAlign.trim() || null,
        title: urlTitle.trim() || null,
        composer: urlComposer.trim() || null,
        tags: urlTags.trim() || null,
        visibility,
        add_to_library: true,
      });
      setUrlPdf('');
      setUrlAlign('');
      setUrlTitle('');
      setUrlComposer('');
      setUrlTags('');
      setUrlMsg({ text: res.message });
      await onRefreshScores();
      onSelectScore(res.score);
      setTab('library');
    } catch (err) {
      setUrlMsg({
        text: err instanceof Error ? err.message : '直链下载失败',
        isError: true,
      });
    } finally {
      setUrlImporting(false);
    }
  };

  const toggleLibrary = async (score: Score) => {
    if (!user) return;
    if (score.in_my_library) {
      await api.removeFromLibrary(score.id);
    } else {
      await api.addToLibrary(score.id);
    }
    await onRefreshScores();
  };

  const visibleSelectedIds = pruneSelectedScoreIds(selectedIds, scores);
  const visibleSelectedSet = new Set(visibleSelectedIds);
  const selectedScores = scores.filter((s) => visibleSelectedSet.has(s.id));
  const isAdmin = user?.role === 'admin';
  const manageableSelectedScores = isAdmin ? selectedScores : [];
  const cachedSelectedScores = selectedScores.filter((s) =>
    Boolean(cachedScoresMap[s.id]?.pdfCached)
  );
  const inLibrarySelectedCount = selectedScores.filter((s) => s.in_my_library).length;

  const notifyFeedback = (msg: string) => {
    setAlignFeedback(msg);
    onNotify?.(msg);
  };

  const handleDeleteScore = async (score: Score) => {
    if (!window.confirm(`确定删除乐谱《${score.title}》吗？`)) return;
    await api.deleteScore(score.id);
    await removeScoreFromOfflineCache(score.id);
    deleteCachedScore(score.id);
    onScoresDeleted([score.id]);
    await onRefreshScores();
  };

  const handleBatchLibrary = async (action: 'add' | 'remove') => {
    if (!user || isOffline || visibleSelectedIds.length === 0) return;
    setBatchActionBusy(action === 'add' ? 'lib_add' : 'lib_remove');
    setAlignFeedback(null);
    try {
      const res = await api.batchLibraryAction(visibleSelectedIds, action);
      await onRefreshScores();
      notifyFeedback(res.message);
    } catch (err) {
      notifyFeedback(err instanceof Error ? err.message : '批量曲库操作失败');
    } finally {
      setBatchActionBusy(null);
    }
  };

  const handleBatchCache = async () => {
    if (isOffline || selectedScores.length === 0) return;
    setBatchActionBusy('cache_add');
    setAlignFeedback(null);
    try {
      await onCacheScores(selectedScores);
    } finally {
      setBatchActionBusy(null);
    }
  };

  const handleBatchRemoveCache = async () => {
    if (cachedSelectedScores.length === 0) return;
    if (!window.confirm(`确定移除选中的 ${cachedSelectedScores.length} 首乐谱的本地离线缓存？`)) {
      return;
    }
    setBatchActionBusy('cache_remove');
    setAlignFeedback(null);
    try {
      await onRemoveCachedScores(cachedSelectedScores);
    } finally {
      setBatchActionBusy(null);
    }
  };

  const handleBatchRetryOmr = async () => {
    if (!user || isOffline || manageableSelectedScores.length === 0) return;
    setBatchActionBusy('omr_retry');
    setAlignFeedback(null);
    try {
      const res = await api.batchRetryOmr(
        manageableSelectedScores.map((s) => s.id),
        retryEngine
      );
      await onRefreshScores();
      notifyFeedback(res.message);
    } catch (err) {
      notifyFeedback(err instanceof Error ? err.message : '批量重新识别失败');
    } finally {
      setBatchActionBusy(null);
    }
  };

  const handleBatchDelete = async () => {
    if (!user || isOffline || manageableSelectedScores.length === 0) return;
    const skippedCount = selectedScores.length - manageableSelectedScores.length;
    const extraHint =
      skippedCount > 0 ? `\n（另有 ${skippedCount} 首无编辑权限，将自动跳过）` : '';
    if (
      !window.confirm(
        `确定永久删除选中的 ${manageableSelectedScores.length} 首乐谱吗？此操作不可恢复。${extraHint}`
      )
    ) {
      return;
    }
    setBatchActionBusy('delete');
    setAlignFeedback(null);
    try {
      const res = await api.batchDeleteScores(manageableSelectedScores.map((s) => s.id));
      for (const sid of res.succeeded_ids) {
        await removeScoreFromOfflineCache(sid);
        deleteCachedScore(sid);
      }
      onScoresDeleted(res.succeeded_ids);
      setSelectedIds([]);
      await onRefreshScores();
      notifyFeedback(res.message);
    } catch (err) {
      notifyFeedback(err instanceof Error ? err.message : '批量删除失败');
    } finally {
      setBatchActionBusy(null);
    }
  };

  const handleRetryOmr = async (score: Score) => {
    try {
      await api.retryOmr(score.id, retryEngine);
      const label =
        retryEngine === 'auto' ? '自动对比' : retryEngine === 'homr' ? 'Homr' : 'Audiveris';
      notifyFeedback(`《${score.title}》已加入识别队列（${label}）`);
      await onRefreshScores();
    } catch (err) {
      notifyFeedback(err instanceof Error ? err.message : '提交重试识别失败');
    }
  };

  const handleVlmRepair = async (score: Score) => {
    if (vlmRepairBusyId !== null) return;
    setVlmRepairBusyId(score.id);
    setAlignFeedback(null);
    try {
      const res = await api.vlmRepairScore(score.id);
      notifyFeedback(res.message);
      await onRefreshScores();
      if (res.score) {
        onScoreUpdated?.(res.score);
      }
    } catch (err) {
      notifyFeedback(err instanceof Error ? err.message : 'VLM 补刀失败');
    } finally {
      setVlmRepairBusyId(null);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwMsg(null);
    if (!pwCurrent) {
      setPwMsg({ text: '请输入当前密码', isError: true });
      return;
    }
    if (pwNew.length < 6) {
      setPwMsg({ text: '新密码至少需要 6 位', isError: true });
      return;
    }
    if (pwNew !== pwConfirm) {
      setPwMsg({ text: '两次输入的新密码不一致', isError: true });
      return;
    }
    setPwBusy(true);
    try {
      const res = await api.changePassword(pwCurrent, pwNew);
      setPwMsg({ text: res.message || '密码修改成功' });
      setPwCurrent('');
      setPwNew('');
      setPwConfirm('');
      onNotify?.('密码已修改');
      window.setTimeout(() => {
        setPwFormOpen(false);
        setPwMsg(null);
      }, 1500);
    } catch (err) {
      setPwMsg({
        text: err instanceof Error ? err.message : '修改密码失败',
        isError: true,
      });
    } finally {
      setPwBusy(false);
    }
  };

  const handleAdminResetPassword = async (targetUser: User) => {
    setAdminUserMsg(null);
    if (adminResetPassword.length < 6) {
      setAdminUserMsg({ text: '新密码至少需要 6 位', isError: true });
      return;
    }
    setAdminResetBusy(true);
    try {
      await api.adminUpdateUser(targetUser.id, { reset_password: adminResetPassword });
      setAdminUserMsg({
        text: `已重置 @${targetUser.username} 的密码`,
      });
      setAdminResetUserId(null);
      setAdminResetPassword('');
    } catch (err) {
      setAdminUserMsg({
        text: err instanceof Error ? err.message : '重置密码失败',
        isError: true,
      });
    } finally {
      setAdminResetBusy(false);
    }
  };

  const handleCancelOmr = async (scoreId: number, titleText?: string) => {
    const key = `score-${scoreId}`;
    setOmrCancellingKey(key);
    try {
      const res = await api.cancelOmr(scoreId);
      const msg = res.message || `已停止${titleText ? `《${titleText}》` : `乐谱 #${scoreId}`}的识别任务`;
      notifyFeedback(msg);
      if (tab === 'admin') {
        setAdminSyncMsg(msg);
        api.adminListOmrJobs().then(setAdminJobs).catch(() => {});
        void loadAdminOmrDiagnostics(true);
      }
      await onRefreshScores();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '停止识别失败';
      notifyFeedback(msg);
      if (tab === 'admin') setAdminSyncMsg(msg);
    } finally {
      setOmrCancellingKey(null);
    }
  };

  const handleCancelAllOmr = async () => {
    if (
      !window.confirm('确定停止全部进行中与排队中的 OMR 识别任务吗？已识别完成的乐谱不受影响。')
    ) {
      return;
    }
    setOmrCancellingKey('all');
    try {
      const res = await api.cancelAllOmr();
      notifyFeedback(res.message || '已停止全部识别任务');
      if (tab === 'admin') {
        setAdminSyncMsg(res.message || '已停止全部识别任务');
        api.adminListOmrJobs().then(setAdminJobs).catch(() => {});
        void loadAdminOmrDiagnostics(true);
      }
      await onRefreshScores();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '停止全部识别失败';
      notifyFeedback(msg);
      if (tab === 'admin') setAdminSyncMsg(msg);
    } finally {
      setOmrCancellingKey(null);
    }
  };

  const handleBindAlignTrack = async (score: Score, file: File | null) => {
    if (!file) return;
    setAlignBusyId(score.id);
    setAlignFeedback(null);
    try {
      const updated = await api.uploadAlignTrack(score.id, file);
      setAlignFeedback(`《${updated.title}》对齐轨已更新，可启用精准跟弹`);
      await onRefreshScores();
      onScoreUpdated?.(updated);
    } catch (err) {
      setAlignFeedback(err instanceof Error ? err.message : '对齐轨上传失败');
    } finally {
      setAlignBusyId(null);
    }
  };

  const toggleUserActive = async (u: User) => {
    const updated = await api.adminUpdateUser(u.id, { is_active: !u.is_active });
    setAdminUsers((prev) => prev.map((x) => (x.id === u.id ? updated : x)));
  };

  const statusBadge = (status: string) => {
    switch (status) {
      case 'ready':
        return <span className="text-[11px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300">可跟弹</span>;
      case 'processing':
      case 'pending':
        return <span className="text-[11px] px-2 py-0.5 rounded bg-amber-500/20 text-amber-300">识别中</span>;
      case 'failed':
        return <span className="text-[11px] px-2 py-0.5 rounded bg-rose-500/20 text-rose-300">识别失败</span>;
      case 'cancelled':
        return <span className="text-[11px] px-2 py-0.5 rounded bg-slate-700/90 text-amber-200/80">已停止</span>;
      default:
        return <span className="text-[11px] px-2 py-0.5 rounded bg-slate-700 text-slate-300">仅PDF</span>;
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex">
      <div className="w-[380px] max-w-[90vw] h-full bg-slate-900 border-r border-slate-700/80 shadow-2xl flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Music className="w-5 h-5 text-amber-400" />
            <span className="font-semibold text-slate-100">Piano Studio</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Account bar */}
        <div className="px-4 py-3 bg-slate-950/60 border-b border-slate-800">
          {user ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-100 flex items-center gap-1.5 flex-wrap">
                    <span className="truncate">{user.display_name || user.username}</span>
                    {user.role === 'admin' && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">
                        管理员
                      </span>
                    )}
                    {isOffline && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-700 text-amber-300">
                        离线
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-slate-400">@{user.username}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={isOffline}
                    onClick={() => {
                      setPwFormOpen((v) => !v);
                      setPwMsg(null);
                    }}
                    title={isOffline ? '离线状态下无法修改密码' : '修改密码'}
                    className={`flex items-center gap-1 text-xs px-2 py-1.5 rounded-lg disabled:opacity-40 ${
                      pwFormOpen
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    改密
                  </button>
                  <button
                    type="button"
                    onClick={() => onAuthChange(null, null)}
                    className="flex items-center gap-1 text-xs px-2 py-1.5 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    退出
                  </button>
                </div>
              </div>

              {pwFormOpen && !isOffline && (
                <form
                  onSubmit={handleChangePassword}
                  className="space-y-1.5 p-2.5 rounded-xl bg-slate-900/90 border border-slate-700/80"
                >
                  <input
                    type="password"
                    value={pwCurrent}
                    onChange={(e) => setPwCurrent(e.target.value)}
                    placeholder="当前密码"
                    autoComplete="current-password"
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                    required
                  />
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      type="password"
                      value={pwNew}
                      onChange={(e) => setPwNew(e.target.value)}
                      placeholder="新密码（>=6位）"
                      autoComplete="new-password"
                      className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                      required
                    />
                    <input
                      type="password"
                      value={pwConfirm}
                      onChange={(e) => setPwConfirm(e.target.value)}
                      placeholder="确认新密码"
                      autoComplete="new-password"
                      className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                      required
                    />
                  </div>
                  {pwMsg && (
                    <p
                      className={`text-[11px] ${
                        pwMsg.isError ? 'text-rose-300' : 'text-emerald-300'
                      }`}
                    >
                      {pwMsg.text}
                    </p>
                  )}
                  <div className="flex justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setPwFormOpen(false);
                        setPwMsg(null);
                        setPwCurrent('');
                        setPwNew('');
                        setPwConfirm('');
                      }}
                      className="text-xs px-2.5 py-1 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={pwBusy}
                      className="inline-flex items-center gap-1 text-xs px-3 py-1 rounded-lg bg-amber-500 text-slate-950 font-medium hover:bg-amber-400 disabled:opacity-50"
                    >
                      {pwBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                      保存密码
                    </button>
                  </div>
                </form>
              )}
            </div>
          ) : (
            <form onSubmit={handleAuthSubmit} className="space-y-2">
              <div className="flex items-center gap-2 text-xs mb-1">
                <button
                  type="button"
                  onClick={() => setAuthMode('login')}
                  className={authMode === 'login' ? 'text-amber-400 font-medium' : 'text-slate-400'}
                >
                  登录
                </button>
                <span className="text-slate-600">/</span>
                <button
                  type="button"
                  onClick={() => setAuthMode('register')}
                  className={authMode === 'register' ? 'text-amber-400 font-medium' : 'text-slate-400'}
                >
                  注册账号
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="用户名"
                  className="px-2.5 py-1.5 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                  required
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="密码"
                  className="px-2.5 py-1.5 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                  required
                />
              </div>
              {authMode === 'register' && (
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="显示昵称（可选）"
                  className="w-full px-2.5 py-1.5 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                />
              )}
              {authError && <p className="text-xs text-rose-400">{authError}</p>}
              <button
                type="submit"
                disabled={isOffline}
                className="w-full py-1.5 text-sm font-medium rounded-lg bg-amber-500 text-slate-950 hover:bg-amber-400 transition-colors disabled:opacity-40"
              >
                {isOffline ? '离线状态下无法登录/注册' : authMode === 'login' ? '登录' : '创建账号并登录'}
              </button>
            </form>
          )}
        </div>

        {/* Offline banner */}
        {isOffline && (
          <div className="flex items-center justify-between gap-2 px-4 py-2 bg-amber-500/15 border-b border-amber-500/30 text-xs text-amber-200">
            <div className="flex items-center gap-1.5 min-w-0">
              <WifiOff className="w-3.5 h-3.5 shrink-0 text-amber-400" />
              <span className="truncate">
                当前离线，仅可打开已缓存乐谱
                {pendingSyncCount > 0 ? `（待同步 ${pendingSyncCount} 条）` : ''}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void onRetryOnline()}
              className="px-2 py-0.5 rounded bg-amber-500/25 border border-amber-400/40 text-amber-200 hover:bg-amber-500/35 shrink-0"
            >
              重试连接
            </button>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="flex border-b border-slate-800 px-2 pt-2 gap-1">
          <button
            type="button"
            onClick={() => setTab('library')}
            className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium rounded-t-lg whitespace-nowrap ${
              tab === 'library' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            曲库
          </button>
          {user && (
            <button
              type="button"
              onClick={() => setTab('practice')}
              className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium rounded-t-lg whitespace-nowrap ${
                tab === 'practice' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              练琴
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab('import')}
            className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium rounded-t-lg whitespace-nowrap ${
              tab === 'import' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Upload className="w-3.5 h-3.5" />
            导入
          </button>
          {user?.role === 'admin' && (
            <button
              type="button"
              onClick={() => setTab('admin')}
              className={`flex-1 flex items-center justify-center gap-1 py-2 text-xs font-medium rounded-t-lg whitespace-nowrap ${
                tab === 'admin' ? 'bg-slate-800 text-amber-300' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Shield className="w-3.5 h-3.5" />
              管理
            </button>
          )}
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-4">
          {tab === 'library' && (() => {
            const cachedCount = Object.values(cachedScoresMap).filter((c) => c.pdfCached).length;
            const hasUncachedVisible = scores.some((s) => {
              const c = cachedScoresMap[s.id];
              return !c?.pdfCached || (s.has_alignment_track && !c.alignCached);
            });
            return (
              <div className="space-y-3">
                {/* Search */}
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    value={searchQuery}
                    onChange={(e) => onSearchChange(e.target.value)}
                    placeholder="搜索曲名、作曲家、标签..."
                    className="w-full pl-9 pr-3 py-2 text-sm rounded-xl bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                  />
                </div>

                {/* Scope switcher */}
                <div className="flex gap-2">
                  {user && (
                    <button
                      type="button"
                      onClick={() => onScopeChange('mine')}
                      className={`flex-1 py-1.5 text-xs rounded-lg flex items-center justify-center gap-1.5 ${
                        scope === 'mine' ? 'bg-amber-500 text-slate-950 font-medium' : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      <Star className="w-3.5 h-3.5" />
                      <span>我的曲库</span>
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[10px] leading-none tabular-nums ${
                          scope === 'mine'
                            ? 'bg-slate-950/15 text-slate-950'
                            : 'bg-slate-700/80 text-slate-300'
                        }`}
                      >
                        {scopeCounts.mine}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onScopeChange('public')}
                    className={`flex-1 py-1.5 text-xs rounded-lg flex items-center justify-center gap-1.5 ${
                      scope === 'public' ? 'bg-amber-500 text-slate-950 font-medium' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>公共曲库</span>
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] leading-none tabular-nums ${
                        scope === 'public'
                          ? 'bg-slate-950/15 text-slate-950'
                          : 'bg-slate-700/80 text-slate-300'
                      }`}
                    >
                      {scopeCounts.public}
                    </span>
                  </button>
                </div>

                {/* Offline cache status strip + batch management toggle */}
                <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-950/60 border border-slate-800 text-[11px] text-slate-400">
                  <span className="truncate">
                    已离线缓存 {cachedCount} 首
                    {storageSummary?.usageBytes ? ` · ${formatBytesHuman(storageSummary.usageBytes)}` : ''}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    {batchCachingText ? (
                      <span className="inline-flex items-center gap-1 text-amber-300">
                        <Loader2 className="w-3 h-3 animate-spin" />
                        {batchCachingText}
                      </span>
                    ) : !selectMode && !isOffline && hasUncachedVisible ? (
                      <button
                        type="button"
                        onClick={() => void onCacheVisibleScores()}
                        className="text-amber-300 hover:text-amber-200"
                      >
                        缓存全部
                      </button>
                    ) : null}
                    {scores.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectMode((prev) => {
                            if (prev) setSelectedIds([]);
                            return !prev;
                          });
                        }}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border transition-colors ${
                          selectMode
                            ? 'bg-amber-500 text-slate-950 border-amber-400 font-medium'
                            : 'bg-slate-900 text-slate-200 border-slate-700 hover:border-amber-500/60 hover:text-amber-200'
                        }`}
                      >
                        <ListChecks className="w-3 h-3" />
                        {selectMode ? '完成' : '批量管理'}
                      </button>
                    )}
                  </div>
                </div>

                {/* Batch Action Panel */}
                {selectMode && (
                  <div className="p-2.5 rounded-xl bg-slate-950/80 border border-amber-500/40 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setSelectedIds(scores.map((s) => s.id))}
                          className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700"
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedIds(invertVisibleScoreSelection(visibleSelectedIds, scores))}
                          className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700"
                        >
                          反选
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedIds([])}
                          className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300 hover:bg-slate-700"
                        >
                          清空
                        </button>
                      </div>
                      <span className="text-slate-400">
                        已选 <span className="text-amber-300 font-semibold">{visibleSelectedIds.length}</span> / {scores.length}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                      {/* Batch Library Add / Remove */}
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={
                            !user || isOffline || visibleSelectedIds.length === 0 || batchActionBusy !== null
                          }
                          onClick={() => void handleBatchLibrary('add')}
                          className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-amber-500/15 border border-amber-500/35 text-amber-200 hover:bg-amber-500/25 disabled:opacity-40"
                        >
                          {batchActionBusy === 'lib_add' ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Star className="w-3 h-3" />
                          )}
                          批量入库
                        </button>
                        {(scope === 'mine' || inLibrarySelectedCount > 0) && (
                          <button
                            type="button"
                            disabled={
                              !user || isOffline || visibleSelectedIds.length === 0 || batchActionBusy !== null
                            }
                            onClick={() => void handleBatchLibrary('remove')}
                            title="移出我的曲库"
                            className="px-2 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 hover:bg-slate-700 disabled:opacity-40"
                          >
                            移出
                          </button>
                        )}
                      </div>

                      {/* Batch Cache / Clear Cache */}
                      <div className="flex gap-1">
                        <button
                          type="button"
                          disabled={
                            isOffline || visibleSelectedIds.length === 0 || batchActionBusy !== null || Boolean(batchCachingText)
                          }
                          onClick={() => void handleBatchCache()}
                          className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-40"
                        >
                          {batchActionBusy === 'cache_add' ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <CloudDownload className="w-3 h-3" />
                          )}
                          批量缓存
                        </button>
                        {cachedSelectedScores.length > 0 && (
                          <button
                            type="button"
                            disabled={batchActionBusy !== null || Boolean(batchCachingText)}
                            onClick={() => void handleBatchRemoveCache()}
                            title="移除所选本地缓存"
                            className="px-2 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-300 hover:bg-slate-700 disabled:opacity-40"
                          >
                            清缓存
                          </button>
                        )}
                      </div>

                      {/* Batch Serial OMR Retry (admin only) */}
                      {isAdmin && (
                        <button
                          type="button"
                          disabled={
                            !user || isOffline || manageableSelectedScores.length === 0 || batchActionBusy !== null
                          }
                          onClick={() => void handleBatchRetryOmr()}
                          className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-sky-500/15 border border-sky-500/35 text-sky-200 hover:bg-sky-500/25 disabled:opacity-40"
                        >
                          {batchActionBusy === 'omr_retry' ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3 h-3" />
                          )}
                          重新识别
                          {manageableSelectedScores.length > 0 ? ` (${manageableSelectedScores.length})` : ''}
                        </button>
                      )}

                      {/* Batch Delete (admin only) */}
                      {isAdmin && (
                        <button
                          type="button"
                          disabled={
                            !user || isOffline || manageableSelectedScores.length === 0 || batchActionBusy !== null
                          }
                          onClick={() => void handleBatchDelete()}
                          className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-rose-500/15 border border-rose-500/35 text-rose-300 hover:bg-rose-500/25 disabled:opacity-40"
                        >
                          {batchActionBusy === 'delete' ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                          批量删除
                          {manageableSelectedScores.length > 0 ? ` (${manageableSelectedScores.length})` : ''}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {isAdmin && !isOffline && (
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-800/60 border border-slate-700/70 text-[11px]">
                    <span className="text-slate-400 shrink-0">重识引擎</span>
                    <div className="flex gap-1">
                      {(
                        [
                          { key: 'auto', label: '自动对比' },
                          { key: 'homr', label: 'Homr' },
                          { key: 'audiveris', label: 'Audiveris' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setRetryEngine(opt.key)}
                          className={`px-2 py-0.5 rounded transition-colors ${
                            retryEngine === opt.key
                              ? 'bg-sky-500 text-slate-950 font-medium'
                              : 'bg-slate-900/70 text-slate-300 hover:bg-slate-700'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {isAdmin && !isOffline && scores.some((s) => s.omr_status === 'pending' || s.omr_status === 'processing') && (
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/35 text-[11px] text-amber-200">
                    <span>
                      正在识别/排队{' '}
                      {scores.filter((s) => s.omr_status === 'pending' || s.omr_status === 'processing').length} 首
                    </span>
                    <button
                      type="button"
                      disabled={omrCancellingKey !== null}
                      onClick={() => void handleCancelAllOmr()}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 disabled:opacity-40"
                    >
                      {omrCancellingKey === 'all' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <CircleStop className="w-3 h-3" />
                      )}
                      停止全部识别
                    </button>
                  </div>
                )}

                {alignFeedback && (
                  <p className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 border border-amber-500/40 text-amber-300">
                    {alignFeedback}
                  </p>
                )}

                {/* List */}
                <div className="space-y-2 pt-1">
                  {scores.length === 0 ? (
                    <p className="text-center text-xs text-slate-500 py-8">
                      {isOffline ? '离线缓存中暂无匹配的乐谱' : '暂无匹配的乐谱'}
                    </p>
                  ) : (
                    scores.map((score) => {
                      const isActive = score.id === activeScoreId;
                      const isSelected = visibleSelectedSet.has(score.id);
                      const canManage = isAdmin;
                      const isAlignBusy = alignBusyId === score.id;
                      const cacheInfo = cachedScoresMap[score.id];
                      const pdfCached = Boolean(cacheInfo?.pdfCached);
                      const isFullyCached =
                        pdfCached && (!score.has_alignment_track || Boolean(cacheInfo?.alignCached));
                      const isCachingThis = cachingScoreId === score.id;

                      return (
                        <div
                          key={score.id}
                          className={`p-3 rounded-xl border transition-colors ${
                            selectMode && isSelected
                              ? 'bg-amber-500/10 border-amber-400/75'
                              : isActive
                                ? 'bg-slate-800 border-amber-400/70'
                                : 'bg-slate-800/50 border-slate-700/60 hover:bg-slate-800'
                          } ${isOffline && !pdfCached ? 'opacity-60' : ''}`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                if (selectMode) {
                                  setSelectedIds((prev) => toggleSelectedScoreId(prev, score.id));
                                  return;
                                }
                                onSelectScore(score);
                                onClose();
                              }}
                              className="flex-1 flex items-start gap-2.5 text-left min-w-0"
                            >
                              {selectMode && (
                                <span className="mt-0.5 shrink-0">
                                  {isSelected ? (
                                    <CheckSquare className="w-4 h-4 text-amber-400" />
                                  ) : (
                                    <Square className="w-4 h-4 text-slate-500" />
                                  )}
                                </span>
                              )}
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-sm font-medium text-slate-100">{score.title}</span>
                                  {statusBadge(score.omr_status)}
                                  {score.in_my_library && selectMode && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                      已入库
                                    </span>
                                  )}
                                  {isFullyCached ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                      离线可用
                                    </span>
                                  ) : pdfCached ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                                      PDF已缓存
                                    </span>
                                  ) : isOffline ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-500 border border-slate-700">
                                      未缓存
                                    </span>
                                  ) : null}
                                </div>
                                <p className="text-xs text-slate-400 mt-0.5">
                                  {score.composer || '未知作曲家'} · {score.page_count || 1} 页
                                </p>
                                {(score.omr_status === 'processing' || score.omr_status === 'pending') && score.omr_message && (
                                  <p
                                    title={score.omr_message}
                                    className="text-[11px] text-amber-300/85 mt-1 truncate leading-snug"
                                  >
                                    {score.omr_message}
                                  </p>
                                )}
                                {score.omr_status === 'failed' && score.omr_message && (
                                  <p
                                    title={score.omr_message}
                                    className="text-[11px] text-rose-300/90 mt-1 line-clamp-2 break-all leading-snug"
                                  >
                                    {score.omr_message}
                                  </p>
                                )}
                              </div>
                            </button>

                            {!selectMode && (
                              <div className="flex items-center gap-0.5 shrink-0">
                                {/* Offline cache / remove control */}
                                {isCachingThis ? (
                                  <span className="p-1.5 text-amber-300" title="正在缓存...">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                  </span>
                                ) : isFullyCached ? (
                                  <button
                                    type="button"
                                    title="已离线缓存（点击移除本地缓存）"
                                    onClick={() => {
                                      if (window.confirm(`移除《${score.title}》的本地离线缓存？`)) {
                                        void onRemoveCachedScore(score);
                                      }
                                    }}
                                    className="p-1.5 rounded-lg text-emerald-400 hover:bg-slate-700 hover:text-emerald-300"
                                  >
                                    <HardDrive className="w-3.5 h-3.5" />
                                  </button>
                                ) : !isOffline ? (
                                  <button
                                    type="button"
                                    title="缓存到本地（离线可用）"
                                    onClick={() => void onCacheScore(score)}
                                    className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-700 hover:text-amber-300"
                                  >
                                    <CloudDownload className="w-3.5 h-3.5" />
                                  </button>
                                ) : null}

                                {user && (
                                  <button
                                    type="button"
                                    disabled={isOffline}
                                    title={score.in_my_library ? '移出我的曲库' : '加入我的曲库'}
                                    onClick={() => toggleLibrary(score)}
                                    className={`p-1.5 rounded-lg disabled:opacity-30 ${
                                      score.in_my_library
                                        ? 'text-amber-400 hover:bg-slate-700'
                                        : 'text-slate-500 hover:bg-slate-700 hover:text-amber-300'
                                    }`}
                                  >
                                    <Star className="w-4 h-4" fill={score.in_my_library ? 'currentColor' : 'none'} />
                                  </button>
                                )}
                                {canManage && !isOffline && (
                                  <>
                                    <label
                                      title={score.has_alignment_track ? '更新对齐轨' : '绑定对齐轨'}
                                      className={`p-1.5 rounded-lg cursor-pointer ${
                                        isAlignBusy
                                          ? 'text-amber-300 opacity-50 pointer-events-none'
                                          : score.has_alignment_track
                                          ? 'text-emerald-400 hover:bg-slate-700'
                                          : 'text-slate-400 hover:bg-slate-700 hover:text-amber-300'
                                      }`}
                                    >
                                      <Link2 className="w-3.5 h-3.5" />
                                      <input
                                        type="file"
                                        accept=".mid,.midi,.musicxml,.xml,.mxl,.json"
                                        className="hidden"
                                        onChange={(e) => {
                                          const file = e.target.files?.[0] || null;
                                          e.target.value = '';
                                          handleBindAlignTrack(score, file);
                                        }}
                                      />
                                    </label>
                                    {(score.omr_status === 'pending' || score.omr_status === 'processing') && (
                                      <button
                                        type="button"
                                        title="停止识别"
                                        disabled={omrCancellingKey !== null}
                                        onClick={() => void handleCancelOmr(score.id, score.title)}
                                        className="p-1.5 rounded-lg text-rose-300 hover:bg-rose-500/20 hover:text-rose-200 disabled:opacity-40"
                                      >
                                        {omrCancellingKey === `score-${score.id}` ? (
                                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                          <CircleStop className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                    )}
                                    {score.has_alignment_track && (
                                      <button
                                        type="button"
                                        title="仅对空小节做 VLM 补刀（需配置 VLM API）"
                                        disabled={vlmRepairBusyId !== null}
                                        onClick={() => void handleVlmRepair(score)}
                                        className="p-1.5 rounded-lg text-violet-300 hover:bg-violet-500/20 hover:text-violet-200 disabled:opacity-40"
                                      >
                                        {vlmRepairBusyId === score.id ? (
                                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                        ) : (
                                          <Sparkles className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      title={`重试识别（${retryEngine === 'auto' ? '自动对比' : retryEngine === 'homr' ? 'Homr' : 'Audiveris'}）`}
                                      onClick={() => void handleRetryOmr(score)}
                                      className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-700 hover:text-slate-100"
                                    >
                                      <RefreshCw className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      title="删除乐谱"
                                      onClick={() => handleDeleteScore(score)}
                                      className="p-1.5 rounded-lg text-slate-400 hover:bg-rose-500/20 hover:text-rose-300"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}

          {tab === 'practice' && user && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-300 uppercase">
                  <BarChart3 className="w-4 h-4 text-amber-400" />
                  练琴记录与统计
                </h3>
                <button
                  type="button"
                  disabled={isOffline || practiceLoading}
                  onClick={() => void loadPracticeSummary()}
                  className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 disabled:opacity-40"
                >
                  {practiceLoading ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  刷新
                </button>
              </div>

              {isOffline && (
                <p className="text-xs text-amber-200/90 leading-relaxed rounded-xl bg-amber-500/10 border border-amber-500/30 p-3">
                  当前处于离线模式，历史练琴统计需连接 NAS 后读取。
                  {pendingSyncCount > 0 ? ` 当前有 ${pendingSyncCount} 条记录待联网同步。` : ''}
                </p>
              )}

              {practiceError && !isOffline && (
                <p className="text-xs text-rose-300 rounded-xl bg-rose-500/10 border border-rose-500/30 p-2.5">
                  {practiceError}
                </p>
              )}

              {!isOffline && practiceLoading && !practiceSummary ? (
                <div className="flex items-center justify-center py-10 text-xs text-slate-400 gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  正在加载练琴统计...
                </div>
              ) : practiceSummary ? (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
                      <p className="text-[11px] text-slate-400">累计练琴时长</p>
                      <p className="text-base font-semibold text-amber-300 mt-1 tabular-nums">
                        {formatDurationHuman(practiceSummary.total_duration_seconds)}
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
                      <p className="text-[11px] text-slate-400">累计练习次数</p>
                      <p className="text-base font-semibold text-slate-100 mt-1 tabular-nums">
                        {practiceSummary.total_sessions} 次 · {practiceSummary.unique_scores_count} 首
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
                      <p className="text-[11px] text-slate-400">近 7 天练琴</p>
                      <p className="text-base font-semibold text-emerald-300 mt-1 tabular-nums">
                        {formatDurationHuman(practiceSummary.last_7_days_duration_seconds)}
                      </p>
                      <p className="text-[10px] text-slate-500 mt-0.5">
                        {practiceSummary.last_7_days_sessions} 次练习
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-800/60 border border-slate-700/60">
                      <p className="text-[11px] text-slate-400">连续练琴</p>
                      <p className="text-base font-semibold text-sky-300 mt-1 tabular-nums">
                        {practiceSummary.streak_days} 天
                      </p>
                    </div>
                  </div>

                  {/* Top Scores */}
                  <div className="space-y-2">
                    <h4 className="text-[11px] font-semibold text-slate-400 uppercase">
                      常练曲目榜
                    </h4>
                    {practiceSummary.top_scores.length === 0 ? (
                      <p className="text-xs text-slate-500 py-3 text-center rounded-xl bg-slate-800/30">
                        暂无练琴记录，打开乐谱点击「开始跟弹」后会自动累计。
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {practiceSummary.top_scores.map((item) => {
                          const targetScore = scores.find((s) => s.id === item.score_id);
                          return (
                            <button
                              key={item.score_id}
                              type="button"
                              disabled={!targetScore}
                              onClick={() => {
                                if (targetScore) {
                                  onSelectScore(targetScore);
                                  onClose();
                                }
                              }}
                              className="w-full text-left flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-800/50 border border-slate-700/60 hover:bg-slate-800 disabled:opacity-75 disabled:cursor-default"
                            >
                              <div className="min-w-0">
                                <p className="text-xs font-medium text-slate-100 truncate">
                                  {item.title}
                                </p>
                                <p className="text-[10px] text-slate-400 truncate">
                                  {item.composer || '未知作曲家'} · {item.session_count} 次
                                </p>
                              </div>
                              <span className="text-xs font-medium text-amber-300 tabular-nums shrink-0">
                                {formatDurationHuman(item.total_duration_seconds)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Recent Sessions */}
                  {practiceSummary.recent_sessions.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-[11px] font-semibold text-slate-400 uppercase">
                        最近练琴记录
                      </h4>
                      <div className="space-y-1.5">
                        {practiceSummary.recent_sessions.slice(0, 15).map((sess) => {
                          const mode = sess.metrics?.follow_mode === 'dtw' ? 'DTW 跟弹' : '音量估算';
                          const avgConf =
                            typeof sess.metrics?.avg_confidence === 'number'
                              ? sess.metrics.avg_confidence
                              : null;
                          const dateText = sess.started_at
                            ? new Date(sess.started_at).toLocaleString('zh-CN', {
                                month: '2-digit',
                                day: '2-digit',
                                hour: '2-digit',
                                minute: '2-digit',
                              })
                            : '';
                          return (
                            <div
                              key={sess.id}
                              className="p-2.5 rounded-lg bg-slate-800/40 border border-slate-700/50 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <p className="text-xs text-slate-100 truncate">{sess.score_title}</p>
                                <p className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5 flex-wrap">
                                  <span className="inline-flex items-center gap-0.5">
                                    <Clock className="w-2.5 h-2.5" />
                                    {dateText}
                                  </span>
                                  <span>{mode}</span>
                                  {avgConf !== null && avgConf > 0 && (
                                    <span className="text-emerald-300/90">
                                      置信 {Math.round(avgConf * 100)}%
                                    </span>
                                  )}
                                </p>
                              </div>
                              <span className="text-[11px] text-slate-200 tabular-nums shrink-0">
                                {formatDurationHuman(sess.duration_seconds)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <p className="text-[10px] text-slate-500 leading-relaxed">
                    每次结束跟弹都会自动记录练习时长与对齐轨迹，为后续演奏打分（节奏 / 音准 / 稳定性）预留数据基础。
                  </p>
                </>
              ) : null}
            </div>
          )}

          {tab === 'import' && (
            <div className="space-y-4">
              {isOffline ? (
                <p className="text-sm text-amber-200/90 leading-relaxed rounded-xl bg-amber-500/10 border border-amber-500/30 p-3">
                  当前处于离线模式，上传、外部搜索导入及管理功能需连接 NAS 后使用。
                </p>
              ) : !user ? (
                <p className="text-sm text-slate-400">请先在上方登录后再导入乐谱。</p>
              ) : (
                <>
                  {/* 5-mode import switcher */}
                  <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-950/70 border border-slate-800">
                    {(
                      [
                        { key: 'local', label: '单曲上传' },
                        { key: 'batch', label: '批量导入' },
                        { key: 'book', label: '曲集拆书' },
                        { key: 'mutopia', label: 'Mutopia 曲库' },
                        { key: 'url', label: '直链 URL' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.key}
                        type="button"
                        onClick={() => setImportMode(m.key)}
                        className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                          importMode === m.key
                            ? 'bg-amber-500 text-slate-950'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/70'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  {importMode === 'batch' && (
                    <div className="space-y-3">
                      {/* Card 1: Multi-file upload */}
                      <form
                        onSubmit={handleAnalyzeBatchFiles}
                        className="space-y-2.5 p-3 rounded-xl bg-slate-800/45 border border-slate-700/70"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                          <Files className="w-3.5 h-3.5 text-amber-400" />
                          <span>方式一：多文件批量上传</span>
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          一次多选多个已拆分的 PDF；同名的 <code className="text-slate-300">.mid / .musicxml / .mxl / .json</code> 可一起选中自动配对。
                        </p>
                        <input
                          type="file"
                          multiple
                          accept=".pdf,.mid,.midi,.musicxml,.xml,.mxl,.json"
                          onChange={(e) => setBatchFiles(Array.from(e.target.files || []))}
                          className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-100"
                        />
                        {batchFiles.length > 0 && (() => {
                          const pdfCount = batchFiles.filter((f) => f.name.toLowerCase().endsWith('.pdf')).length;
                          const alignCount = batchFiles.length - pdfCount;
                          const totalBytes = batchFiles.reduce((acc, f) => acc + f.size, 0);
                          return (
                            <p className="text-[11px] text-amber-300">
                              已选 {batchFiles.length} 个文件（PDF {pdfCount}，对齐轨 {alignCount}，共 {formatBytesHuman(totalBytes)}）
                            </p>
                          );
                        })()}
                        <button
                          type="submit"
                          disabled={batchBusy !== null || batchFiles.length === 0}
                          className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-45"
                        >
                          {batchBusy === '__files__' ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              正在上传并识别...
                            </>
                          ) : (
                            <>
                              <Upload className="w-3.5 h-3.5" />
                              上传并批量识别
                            </>
                          )}
                        </button>
                      </form>

                      {/* Card 2: ZIP upload */}
                      <form
                        onSubmit={handleAnalyzeBatchZip}
                        className="space-y-2.5 p-3 rounded-xl bg-slate-800/45 border border-slate-700/70"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                          <FileArchive className="w-3.5 h-3.5 text-amber-400" />
                          <span>方式二：ZIP 压缩包上传</span>
                        </div>
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          支持中文文件名与多级子目录（自动转为标签），包内同目录同名 <code className="text-slate-300">.mid / .musicxml</code> 自动配对。上限 300 MB。
                        </p>
                        <input
                          type="file"
                          accept=".zip,application/zip"
                          onChange={(e) => setBatchZipFile(e.target.files?.[0] || null)}
                          className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-100"
                        />
                        {batchZipFile && (
                          <p className="text-[11px] text-amber-300 truncate">
                            已选：{batchZipFile.name}（{formatBytesHuman(batchZipFile.size)}）
                          </p>
                        )}
                        <button
                          type="submit"
                          disabled={batchBusy !== null || !batchZipFile}
                          className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-slate-700 text-slate-100 text-xs font-medium hover:bg-slate-600 disabled:opacity-45"
                        >
                          {batchBusy === '__zip__' ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                              正在解压并识别...
                            </>
                          ) : (
                            <>
                              <FileArchive className="w-3.5 h-3.5 text-amber-400" />
                              上传 ZIP 并识别
                            </>
                          )}
                        </button>
                      </form>

                      {/* Card 3: Server directory scan */}
                      <div className="space-y-2.5 p-3 rounded-xl bg-slate-800/45 border border-slate-700/70">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 text-xs font-medium text-slate-100">
                            <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                            <span>方式三：服务端目录扫描</span>
                          </span>
                          <button
                            type="button"
                            disabled={batchDirLoading}
                            onClick={() => void loadBatchDirectory()}
                            className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 ${batchDirLoading ? 'animate-spin' : ''}`} />
                            刷新列表
                          </button>
                        </div>

                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          大批量文件直接放入飞牛目录{' '}
                          <code className="text-slate-200 break-all">
                            {batchDirInfo?.display_path || '/vol1/1000/Docker/piano/data/batch_import/'}
                          </code>
                          （导入不会删除原文件）。
                        </p>

                        {batchDirLoading ? (
                          <div className="flex items-center gap-2 py-2 text-xs text-slate-400">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                            正在扫描服务端目录...
                          </div>
                        ) : !batchDirInfo ||
                          (batchDirInfo.total_pdf_count === 0 && batchDirInfo.zip_files.length === 0) ? (
                          <div className="rounded-lg border border-dashed border-slate-700 bg-slate-950/40 px-3 py-2.5 text-[11px] text-slate-500">
                            batch_import 目录暂无 PDF 或 ZIP 文件
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {batchDirInfo.total_pdf_count > 0 && (
                              <button
                                type="button"
                                disabled={batchBusy !== null}
                                onClick={() => void handleAnalyzeBatchDir({ subdir: '' }, '__dir_all__')}
                                className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-xs font-medium hover:bg-emerald-500/30 disabled:opacity-45"
                              >
                                {batchBusy === '__dir_all__' ? (
                                  <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    扫描识别中...
                                  </>
                                ) : (
                                  <>
                                    <Layers className="w-3.5 h-3.5" />
                                    扫描全部目录（{batchDirInfo.total_pdf_count} 个 PDF
                                    {batchDirInfo.total_align_count > 0
                                      ? ` / ${batchDirInfo.total_align_count} 对齐轨`
                                      : ''}
                                    ）
                                  </>
                                )}
                              </button>
                            )}

                            {batchDirInfo.subdirs.map((sub) => {
                              const busyKey = `dir:${sub.rel_path}`;
                              return (
                                <div
                                  key={sub.rel_path}
                                  className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-900/60 border border-slate-700/60"
                                >
                                  <div className="min-w-0">
                                    <p className="text-xs text-slate-100 truncate font-medium">
                                      📁 {sub.name}
                                    </p>
                                    <p className="text-[10px] text-slate-400">
                                      {sub.pdf_count} PDF
                                      {sub.align_count > 0 ? ` · ${sub.align_count} 对齐轨` : ''}
                                      {' · '}
                                      {formatBytesHuman(sub.total_bytes)}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={batchBusy !== null || sub.pdf_count === 0}
                                    onClick={() =>
                                      void handleAnalyzeBatchDir({ subdir: sub.rel_path }, busyKey)
                                    }
                                    className="px-2.5 py-1 rounded-lg bg-amber-500 text-slate-950 text-[11px] font-medium hover:bg-amber-400 disabled:opacity-40 shrink-0"
                                  >
                                    {batchBusy === busyKey ? '识别中' : '扫描此目录'}
                                  </button>
                                </div>
                              );
                            })}

                            {batchDirInfo.zip_files.map((zf) => {
                              const busyKey = `zip:${zf.filename}`;
                              return (
                                <div
                                  key={zf.filename}
                                  className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-900/60 border border-slate-700/60"
                                >
                                  <div className="min-w-0">
                                    <p className="text-xs text-slate-100 truncate font-medium">
                                      📦 {zf.filename}
                                    </p>
                                    <p className="text-[10px] text-slate-400">
                                      {formatBytesHuman(zf.size_bytes)}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={batchBusy !== null}
                                    onClick={() =>
                                      void handleAnalyzeBatchDir({ zip_filename: zf.filename }, busyKey)
                                    }
                                    className="px-2.5 py-1 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 text-[11px] font-medium hover:bg-sky-500/30 disabled:opacity-40 shrink-0"
                                  >
                                    {batchBusy === busyKey ? '解压中' : '解压识别'}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {batchMsg && (
                        <p
                          className={`text-xs rounded-lg px-2.5 py-2 border ${
                            batchMsg.isError
                              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                          }`}
                        >
                          {batchMsg.text}
                        </p>
                      )}
                    </div>
                  )}

                  {importMode === 'book' && (
                    <div className="space-y-3">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                            <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                            NAS inbox 目录曲集
                          </span>
                          <button
                            type="button"
                            disabled={inboxLoading}
                            onClick={() => void loadBookInbox()}
                            className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200 disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 ${inboxLoading ? 'animate-spin' : ''}`} />
                            刷新列表
                          </button>
                        </div>

                        <p className="text-[11px] text-slate-500 leading-relaxed">
                          大文件推荐直接放入飞牛目录 <code className="text-slate-300">/vol1/1000/Docker/piano/data/inbox/</code>，无需浏览器上传。
                        </p>

                        {inboxLoading ? (
                          <div className="flex items-center gap-2 py-3 text-xs text-slate-400">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                            正在扫描 inbox 目录...
                          </div>
                        ) : inboxFiles.length === 0 ? (
                          <div className="rounded-lg border border-dashed border-slate-700 bg-slate-950/40 px-3 py-3 text-xs text-slate-500">
                            inbox 目录暂无 PDF 曲集文件
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {inboxFiles.map((f) => {
                              const isBusy = bookAnalyzing === f.filename;
                              return (
                                <div
                                  key={f.filename}
                                  className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-800/60 border border-slate-700/70"
                                >
                                  <div className="min-w-0">
                                    <p className="text-xs font-medium text-slate-100 truncate">
                                      {f.filename}
                                    </p>
                                    <p className="text-[11px] text-slate-400 mt-0.5">
                                      {formatBytesHuman(f.size_bytes)}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    disabled={bookAnalyzing !== null}
                                    onClick={() => void handleAnalyzeInboxBook(f.filename)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-medium hover:bg-amber-400 disabled:opacity-50 shrink-0"
                                  >
                                    {isBusy ? (
                                      <>
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        分析中
                                      </>
                                    ) : (
                                      '自动分析'
                                    )}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <div className="border-t border-slate-800 pt-3">
                        <form onSubmit={handleAnalyzeUploadedBook} className="space-y-2.5">
                          <label className="block text-xs text-slate-300">
                            或直接上传曲集 PDF（最大 300 MB）
                          </label>
                          <input
                            type="file"
                            accept="application/pdf,.pdf"
                            onChange={(e) => setBookPdfFile(e.target.files?.[0] || null)}
                            className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-100"
                          />
                          <button
                            type="submit"
                            disabled={bookAnalyzing !== null || !bookPdfFile}
                            className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-100 text-xs font-medium hover:bg-slate-700 disabled:opacity-50"
                          >
                            {bookAnalyzing === '__upload__' ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                                正在解析文本层与曲目边界...
                              </>
                            ) : (
                              <>
                                <BookOpen className="w-3.5 h-3.5 text-amber-400" />
                                上传并自动分析
                              </>
                            )}
                          </button>
                        </form>
                      </div>

                      {bookMsg && (
                        <p
                          className={`text-xs rounded-lg px-2.5 py-2 border ${
                            bookMsg.isError
                              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                          }`}
                        >
                          {bookMsg.text}
                        </p>
                      )}
                    </div>
                  )}

                  {importMode === 'local' && (
                    <form onSubmit={handleUpload} className="space-y-3">
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">曲名 *</label>
                        <input
                          value={title}
                          onChange={(e) => setTitle(e.target.value)}
                          placeholder="例如：月光奏鸣曲 第一乐章"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">作曲家</label>
                        <input
                          value={composer}
                          onChange={(e) => setComposer(e.target.value)}
                          placeholder="例如：贝多芬"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">标签（逗号分隔）</label>
                        <input
                          value={tags}
                          onChange={(e) => setTags(e.target.value)}
                          placeholder="古典, 奏鸣曲, 练习曲"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">可见范围</label>
                        <select
                          value={visibility}
                          onChange={(e) => setVisibility(e.target.value as Visibility)}
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        >
                          <option value="public">公共曲库（其他账号可挑选入库）</option>
                          <option value="private">仅自己可见</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">扫描版乐谱 PDF *</label>
                        <input
                          type="file"
                          accept="application/pdf,.pdf"
                          onChange={(e) => setPdfFile(e.target.files?.[0] || null)}
                          className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-100"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">
                          可选对齐轨（.mid / .musicxml / .json）
                        </label>
                        <input
                          type="file"
                          accept=".mid,.midi,.musicxml,.xml,.mxl,.json"
                          onChange={(e) => setAlignFile(e.target.files?.[0] || null)}
                          className="w-full text-xs text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-slate-100"
                        />
                      </div>
                      {importMsg && <p className="text-xs text-amber-300">{importMsg}</p>}
                      <button
                        type="submit"
                        disabled={uploading}
                        className="w-full py-2.5 rounded-xl bg-amber-500 text-slate-950 font-medium text-sm hover:bg-amber-400 disabled:opacity-50"
                      >
                        {uploading ? '正在上传并排队识别...' : '上传并加入曲库'}
                      </button>
                    </form>
                  )}

                  {importMode === 'mutopia' && (
                    <div className="space-y-3">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          runMutopiaSearch(mutopiaQuery);
                        }}
                        className="flex gap-2"
                      >
                        <div className="relative flex-1">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                          <input
                            value={mutopiaQuery}
                            onChange={(e) => setMutopiaQuery(e.target.value)}
                            placeholder="搜索英文曲名/作曲家/编号"
                            className="w-full pl-8 pr-2.5 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={mutopiaSearching}
                          className="px-3.5 py-2 rounded-lg bg-amber-500 text-slate-950 text-xs font-medium hover:bg-amber-400 disabled:opacity-50 shrink-0"
                        >
                          {mutopiaSearching ? '搜索中' : '搜索'}
                        </button>
                      </form>

                      {/* Quick picks */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-slate-500">快捷：</span>
                        {MUTOPIA_QUICK_PICKS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            onClick={() => runMutopiaSearch(chip)}
                            className="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700 hover:border-amber-400/60 hover:text-amber-300"
                          >
                            {chip}
                          </button>
                        ))}
                      </div>

                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">导入可见范围</label>
                        <select
                          value={visibility}
                          onChange={(e) => setVisibility(e.target.value as Visibility)}
                          className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        >
                          <option value="public">公共曲库（其他账号可挑选入库）</option>
                          <option value="private">仅自己可见</option>
                        </select>
                      </div>

                      {mutopiaMsg && (
                        <p
                          className={`text-xs rounded-lg px-2.5 py-2 border ${
                            mutopiaMsg.isError
                              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                          }`}
                        >
                          {mutopiaMsg.text}
                        </p>
                      )}

                      {mutopiaSearching ? (
                        <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-400">
                          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                          正在检索 Mutopia 公版钢琴曲库...
                        </div>
                      ) : mutopiaItems.length > 0 ? (
                        <div className="space-y-2">
                          {mutopiaItems.map((item) => {
                            const isBusy = mutopiaImportingId === item.external_id;
                            const imported = Boolean(item.already_imported_score_id);
                            return (
                              <div
                                key={item.external_id}
                                className="p-2.5 rounded-xl bg-slate-800/60 border border-slate-700/70 space-y-2"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <p className="text-sm font-medium text-slate-100 leading-snug break-words">
                                      {item.title}
                                    </p>
                                    <p className="text-xs text-slate-400 mt-0.5 truncate">
                                      {item.composer || '未知作曲家'}
                                      {item.opus ? ` · ${item.opus}` : ''}
                                    </p>
                                  </div>
                                  {item.info_url && (
                                    <a
                                      href={item.info_url}
                                      target="_blank"
                                      rel="noreferrer"
                                      title="查看 Mutopia 详情"
                                      className="p-1 text-slate-500 hover:text-slate-200 shrink-0"
                                    >
                                      <ExternalLink className="w-3.5 h-3.5" />
                                    </a>
                                  )}
                                </div>

                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-1">
                                    {item.align_kind === 'midi' && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                                        含 MIDI
                                      </span>
                                    )}
                                    {item.align_kind === 'midi_zip' && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300">
                                        MIDI 压缩包
                                      </span>
                                    )}
                                    {item.align_kind === 'none' && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-700 text-slate-300">
                                        仅 PDF
                                      </span>
                                    )}
                                    {item.style && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-900/70 text-slate-400">
                                        {item.style}
                                      </span>
                                    )}
                                  </div>

                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleMutopiaImport(item)}
                                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium shrink-0 disabled:opacity-50 ${
                                      imported
                                        ? 'bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/30'
                                        : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                                    }`}
                                  >
                                    {isBusy ? (
                                      <>
                                        <Loader2 className="w-3 h-3 animate-spin" />
                                        导入中
                                      </>
                                    ) : imported ? (
                                      '已入库 · 打开'
                                    ) : (
                                      <>
                                        <Download className="w-3 h-3" />
                                        一键导入
                                      </>
                                    )}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : !mutopiaSearched ? (
                        <p className="text-xs text-slate-500 leading-relaxed">
                          由飞牛 NAS 服务端直连 Mutopia 公版钢琴曲库检索，并自动配对下载 A4 PDF 与 MIDI 对齐轨（支持多乐章 MIDI 压缩包）。
                        </p>
                      ) : null}
                    </div>
                  )}

                  {importMode === 'url' && (
                    <form onSubmit={handleUrlImport} className="space-y-3">
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">PDF 直链 URL *</label>
                        <input
                          type="url"
                          value={urlPdf}
                          onChange={(e) => setUrlPdf(e.target.value)}
                          placeholder="https://example.com/score.pdf"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                          required
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">
                          对齐轨直链 URL（可选）
                        </label>
                        <input
                          type="url"
                          value={urlAlign}
                          onChange={(e) => setUrlAlign(e.target.value)}
                          placeholder=".mid / .musicxml / .mxl / .json / MIDI .zip"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">
                          曲名（可选，留空自动从链接提取）
                        </label>
                        <input
                          value={urlTitle}
                          onChange={(e) => setUrlTitle(e.target.value)}
                          placeholder="例如：Clair de Lune"
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">作曲家</label>
                          <input
                            value={urlComposer}
                            onChange={(e) => setUrlComposer(e.target.value)}
                            placeholder="例如：德彪西"
                            className="w-full px-2.5 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-xs text-slate-300 mb-1">标签</label>
                          <input
                            value={urlTags}
                            onChange={(e) => setUrlTags(e.target.value)}
                            placeholder="古典, 印象派"
                            className="w-full px-2.5 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-xs text-slate-300 mb-1">可见范围</label>
                        <select
                          value={visibility}
                          onChange={(e) => setVisibility(e.target.value as Visibility)}
                          className="w-full px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
                        >
                          <option value="public">公共曲库（其他账号可挑选入库）</option>
                          <option value="private">仅自己可见</option>
                        </select>
                      </div>
                      {urlMsg && (
                        <p
                          className={`text-xs rounded-lg px-2.5 py-2 border ${
                            urlMsg.isError
                              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                          }`}
                        >
                          {urlMsg.text}
                        </p>
                      )}
                      <button
                        type="submit"
                        disabled={urlImporting}
                        className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-amber-500 text-slate-950 font-medium text-sm hover:bg-amber-400 disabled:opacity-50"
                      >
                        {urlImporting ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            正在下载并校验入库...
                          </>
                        ) : (
                          <>
                            <Download className="w-4 h-4" />
                            下载并入库
                          </>
                        )}
                      </button>
                      <p className="text-[11px] text-slate-500 leading-relaxed">
                        服务端已启用 SSRF 防护与文件头校验；单文件上限 PDF 50 MB / 对齐轨 10 MB。若 NAS 无法访问外网，可在 .env 中配置 HTTP_PROXY / HTTPS_PROXY。
                      </p>
                    </form>
                  )}
                </>
              )}
            </div>
          )}

          {tab === 'admin' && user?.role === 'admin' && (
            isOffline ? (
              <p className="text-sm text-amber-200/90 leading-relaxed rounded-xl bg-amber-500/10 border border-amber-500/30 p-3">
                当前处于离线模式，上传、外部搜索导入及管理功能需连接 NAS 后使用。
              </p>
            ) : (
            <div className="space-y-5">
              <div>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-300 uppercase mb-2">
                  <Users className="w-4 h-4" />
                  用户管理 ({adminUsers.length})
                </h3>
                {adminUserMsg && (
                  <p
                    className={`mb-2 text-[11px] px-2.5 py-1.5 rounded-lg border ${
                      adminUserMsg.isError
                        ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                        : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    }`}
                  >
                    {adminUserMsg.text}
                  </p>
                )}
                <div className="space-y-2">
                  {adminUsers.map((u) => (
                    <div
                      key={u.id}
                      className="p-2.5 rounded-lg bg-slate-800/60 border border-slate-700/60 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-sm text-slate-100 truncate">
                            {u.display_name || u.username}
                            <span className="ml-2 text-[10px] text-slate-400">{u.role}</span>
                          </p>
                          <p className="text-xs text-slate-500 truncate">@{u.username}</p>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setAdminUserMsg(null);
                              if (adminResetUserId === u.id) {
                                setAdminResetUserId(null);
                                setAdminResetPassword('');
                              } else {
                                setAdminResetUserId(u.id);
                                setAdminResetPassword('');
                              }
                            }}
                            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-slate-700 text-slate-200 hover:bg-slate-600"
                          >
                            <KeyRound className="w-3 h-3" />
                            改密
                          </button>
                          {u.id !== user.id && (
                            <button
                              type="button"
                              onClick={() => toggleUserActive(u)}
                              className={`text-xs px-2 py-1 rounded ${
                                u.is_active
                                  ? 'bg-rose-500/20 text-rose-300'
                                  : 'bg-emerald-500/20 text-emerald-300'
                              }`}
                            >
                              {u.is_active ? '禁用' : '启用'}
                            </button>
                          )}
                        </div>
                      </div>
                      {adminResetUserId === u.id && (
                        <div className="flex items-center gap-1.5 pt-1 border-t border-slate-700/60">
                          <input
                            type="password"
                            value={adminResetPassword}
                            onChange={(e) => setAdminResetPassword(e.target.value)}
                            placeholder="新密码（至少 6 位）"
                            className="flex-1 min-w-0 px-2 py-1 text-xs rounded bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:border-amber-400"
                          />
                          <button
                            type="button"
                            disabled={adminResetBusy}
                            onClick={() => void handleAdminResetPassword(u)}
                            className="text-xs px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-medium hover:bg-amber-400 disabled:opacity-50 shrink-0"
                          >
                            {adminResetBusy ? '保存中' : '保存'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setAdminResetUserId(null);
                              setAdminResetPassword('');
                            }}
                            className="text-xs px-2 py-1 rounded bg-slate-700 text-slate-300 hover:bg-slate-600 shrink-0"
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* OMR service health, persistent model weights & live logs */}
              <div className="space-y-2 p-2.5 rounded-xl bg-slate-800/50 border border-slate-700/70">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-200 uppercase">
                    OMR 服务与模型监控
                  </h3>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={
                        !adminOmrDiag ||
                        (adminLogSource === 'omr'
                          ? adminOmrDiag.omr_service_logs.length === 0
                          : adminLogSource === 'audiveris'
                            ? (adminOmrDiag.audiveris_service_logs?.length ?? 0) === 0
                            : adminOmrDiag.backend_logs.length === 0)
                      }
                      onClick={() => void handleCopyAdminLogs()}
                      className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-slate-700/80 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
                    >
                      {adminLogCopied ? (
                        <Check className="w-3 h-3 text-emerald-300" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {adminLogCopied ? '已复制' : '复制日志'}
                    </button>
                    <button
                      type="button"
                      disabled={adminDiagLoading}
                      onClick={() => {
                        api.adminListOmrJobs().then(setAdminJobs).catch(() => {});
                        void loadAdminOmrDiagnostics();
                      }}
                      className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-slate-700/80 text-slate-200 hover:bg-slate-600 disabled:opacity-50"
                    >
                      {adminDiagLoading ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3 h-3" />
                      )}
                      刷新日志
                    </button>
                  </div>
                </div>

                {adminOmrDiag ? (
                  <div className="space-y-2 text-[11px]">
                    <div className="flex flex-wrap gap-1.5">
                      <span
                        className={`px-1.5 py-0.5 rounded ${
                          adminOmrDiag.health.available
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-rose-500/20 text-rose-300'
                        }`}
                      >
                        Homr {adminOmrDiag.health.available ? '在线' : '不可达'}
                      </span>
                      {adminOmrDiag.health.available && (
                        <span
                          className={`px-1.5 py-0.5 rounded ${
                            adminOmrDiag.health.onnxruntime_installed
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          onnxruntime {adminOmrDiag.health.onnxruntime_installed ? '就绪' : '缺失'}
                        </span>
                      )}
                      {adminOmrDiag.health.available && (adminOmrDiag.health.models_total ?? 0) > 0 && (
                        <span
                          className={`px-1.5 py-0.5 rounded ${
                            adminOmrDiag.health.models_ready
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          权重 {adminOmrDiag.health.models_present ?? 0}/{adminOmrDiag.health.models_total}
                          {adminOmrDiag.health.models_ready
                            ? ' 已持久化就绪'
                            : `（缺失 ${(adminOmrDiag.health.models_total ?? 0) - (adminOmrDiag.health.models_present ?? 0)} 个）`}
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 rounded ${
                          adminOmrDiag.audiveris_health?.available
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : adminOmrDiag.audiveris_service_url
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-slate-700/80 text-slate-400'
                        }`}
                      >
                        Audiveris{' '}
                        {adminOmrDiag.audiveris_health?.available
                          ? '在线'
                          : adminOmrDiag.audiveris_service_url
                            ? '不可达'
                            : '未配置'}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded ${
                          adminOmrDiag.vlm?.configured
                            ? 'bg-violet-500/20 text-violet-300'
                            : adminOmrDiag.vlm?.enabled
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-slate-700/80 text-slate-400'
                        }`}
                        title={adminOmrDiag.vlm?.api_url || ''}
                      >
                        VLM{' '}
                        {adminOmrDiag.vlm?.configured
                          ? `就绪 (${adminOmrDiag.vlm.model})`
                          : adminOmrDiag.vlm?.enabled
                            ? '缺少 Key/URL'
                            : '未启用'}
                      </span>
                      {adminOmrDiag.omr_primary_engine && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300">
                          路由: {adminOmrDiag.omr_primary_engine}
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.5 rounded ${
                          adminOmrDiag.health.busy || adminOmrDiag.audiveris_health?.busy
                            ? 'bg-amber-500/20 text-amber-300'
                            : 'bg-slate-700/80 text-slate-300'
                        }`}
                      >
                        {adminOmrDiag.health.busy
                          ? `Homr 执行中: ${adminOmrDiag.health.stage || 'running'} (${adminOmrDiag.health.elapsed_sec ?? 0}s)`
                          : adminOmrDiag.audiveris_health?.busy
                            ? `Audiveris 执行中: ${adminOmrDiag.audiveris_health.stage || 'running'} (${adminOmrDiag.audiveris_health.elapsed_sec ?? 0}s)`
                            : '空闲'}
                      </span>
                    </div>

                    {adminOmrDiag.health.busy && adminOmrDiag.health.last_detail && (
                      <p className="text-amber-300/90 truncate" title={adminOmrDiag.health.last_detail}>
                        当前: {adminOmrDiag.health.current_task ? `[${adminOmrDiag.health.current_task}] ` : ''}
                        {adminOmrDiag.health.last_detail}
                      </p>
                    )}

                    {adminOmrDiag.audiveris_health?.busy && adminOmrDiag.audiveris_health.last_detail && (
                      <p className="text-amber-300/90 truncate" title={adminOmrDiag.audiveris_health.last_detail}>
                        Audiveris: {adminOmrDiag.audiveris_health.current_task ? `[${adminOmrDiag.audiveris_health.current_task}] ` : ''}
                        {adminOmrDiag.audiveris_health.last_detail}
                      </p>
                    )}

                    {adminOmrDiag.health.missing_models && adminOmrDiag.health.missing_models.length > 0 && (
                      <div
                        className="p-2 rounded bg-rose-500/10 border border-rose-500/30 text-rose-200/95 space-y-1 selectable-text"
                        style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                      >
                        <p>
                          请将缺失的 `.zip` / `.onnx` 放入宿主机{' '}
                          <code className="text-[10px] text-rose-100">/vol1/1000/Docker/piano/data/homr_models/</code>{' '}
                          后点击「扫描权重目录」：
                        </p>
                        <p className="text-[10px] break-all text-rose-300">
                          {adminOmrDiag.health.missing_models.map((m) => m.zip_name).join('、')}
                        </p>
                      </div>
                    )}

                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={adminModelSyncing || !adminOmrDiag.health.configured}
                        onClick={() => void handleSyncOmrModels(false)}
                        className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-slate-700/80 text-slate-100 hover:bg-slate-600 disabled:opacity-40"
                      >
                        {adminModelSyncing ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <HardDrive className="w-3 h-3" />
                        )}
                        扫描权重目录
                      </button>
                      <button
                        type="button"
                        disabled={adminModelSyncing || !adminOmrDiag.health.configured}
                        onClick={() => void handleSyncOmrModels(true)}
                        className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-sky-500/20 border border-sky-500/35 text-sky-200 hover:bg-sky-500/30 disabled:opacity-40"
                      >
                        {adminModelSyncing ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Download className="w-3 h-3" />
                        )}
                        联网拉取权重
                      </button>
                    </div>

                    {(adminOmrDiag.health.busy ||
                      adminOmrDiag.audiveris_health?.busy ||
                      adminJobs.some((j) => j.status === 'pending' || j.status === 'processing')) && (
                      <button
                        type="button"
                        disabled={omrCancellingKey !== null}
                        onClick={() => void handleCancelAllOmr()}
                        className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 disabled:opacity-40"
                      >
                        {omrCancellingKey === 'all' ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <CircleStop className="w-3 h-3" />
                        )}
                        停止全部识别
                      </button>
                    )}

                    {adminSyncMsg && (
                      <p
                        className="text-[11px] px-2 py-1 rounded bg-slate-900/80 border border-slate-700 text-amber-200 break-all selectable-text"
                        style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                      >
                        {adminSyncMsg}
                      </p>
                    )}

                    {adminOmrDiag.omr_service_error && (
                      <p
                        className="text-[11px] text-rose-300 break-all selectable-text"
                        style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                      >
                        Homr: {adminOmrDiag.omr_service_error}
                      </p>
                    )}

                    {adminOmrDiag.audiveris_service_error && (
                      <p
                        className="text-[11px] text-rose-300 break-all selectable-text"
                        style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                      >
                        Audiveris: {adminOmrDiag.audiveris_service_error}
                      </p>
                    )}

                    <div className="flex gap-1 pt-0.5">
                      <button
                        type="button"
                        onClick={() => setAdminLogSource('omr')}
                        className={`flex-1 py-1 rounded text-[11px] ${
                          adminLogSource === 'omr'
                            ? 'bg-amber-500 text-slate-950 font-medium'
                            : 'bg-slate-900/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Homr ({adminOmrDiag.omr_service_logs.length})
                      </button>
                      {adminOmrDiag.audiveris_service_url && (
                        <button
                          type="button"
                          onClick={() => setAdminLogSource('audiveris')}
                          className={`flex-1 py-1 rounded text-[11px] ${
                            adminLogSource === 'audiveris'
                              ? 'bg-amber-500 text-slate-950 font-medium'
                              : 'bg-slate-900/70 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          Audiveris ({adminOmrDiag.audiveris_service_logs?.length ?? 0})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setAdminLogSource('backend')}
                        className={`flex-1 py-1 rounded text-[11px] ${
                          adminLogSource === 'backend'
                            ? 'bg-amber-500 text-slate-950 font-medium'
                            : 'bg-slate-900/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        后端调度 ({adminOmrDiag.backend_logs.length})
                      </button>
                    </div>

                    <textarea
                      ref={adminLogTextareaRef}
                      readOnly
                      aria-label="OMR 日志输出"
                      value={(() => {
                        const lines =
                          adminLogSource === 'omr'
                            ? adminOmrDiag.omr_service_logs
                            : adminLogSource === 'audiveris'
                              ? adminOmrDiag.audiveris_service_logs ?? []
                              : adminOmrDiag.backend_logs;
                        return lines.length > 0 ? lines.join('\n') : '暂无日志输出';
                      })()}
                      className="w-full h-52 resize-y overflow-y-auto p-2 rounded bg-slate-950/90 border border-slate-800 text-[10px] leading-relaxed font-mono text-slate-300 selectable-text focus:outline-none focus:border-amber-500/50"
                      style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                    />
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    {adminDiagLoading ? '正在获取 OMR 监控信息...' : '点击「刷新日志」查看服务与权重状态'}
                  </p>
                )}
              </div>

              <div>
                <h3 className="text-xs font-semibold text-slate-300 uppercase mb-2">
                  近期 OMR 任务 ({adminJobs.length})
                </h3>
                <div className="space-y-1.5">
                  {adminJobs.slice(0, 12).map((job) => (
                    <div
                      key={job.id}
                      className="text-xs p-2 rounded bg-slate-800/40"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-300">
                          乐谱 #{job.score_id} · {job.engine}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={
                              job.status === 'failed'
                                ? 'text-rose-300'
                                : job.status === 'ready'
                                  ? 'text-emerald-300'
                                  : job.status === 'cancelled'
                                    ? 'text-slate-400'
                                    : 'text-amber-300'
                            }
                          >
                            {job.status} ({job.progress}%)
                          </span>
                          {(job.status === 'pending' || job.status === 'processing') && (
                            <button
                              type="button"
                              disabled={omrCancellingKey !== null}
                              onClick={() => void handleCancelOmr(job.score_id)}
                              className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 disabled:opacity-40"
                            >
                              <CircleStop className="w-2.5 h-2.5" />
                              停止
                            </button>
                          )}
                        </div>
                      </div>
                      {job.error_message && (
                        <p
                          title={job.error_message}
                          className="text-[11px] text-rose-300/90 mt-1 break-all leading-snug selectable-text"
                          style={{ userSelect: 'text', WebkitUserSelect: 'text', WebkitTouchCallout: 'default' } as React.CSSProperties}
                        >
                          {job.error_message}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            )
          )}
        </div>
      </div>

      {/* Backdrop click to close */}
      <div className="flex-1 bg-black/50 backdrop-blur-[1px]" onClick={onClose} />
    </div>
  );
};
