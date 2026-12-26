import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PageTurner } from '../core/pageTurner';
import { TurnMode } from '../core/types';
import { api } from '../api/client';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface ScoreViewerProps {
  scoreId: number | null;
  scoreTitle?: string;
  currentPage: number;
  totalPages: number;
  turnMode: TurnMode;
  preTurnNextHalf: boolean;
  onPagesLoaded: (count: number) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

const PdfPageCanvas: React.FC<{
  pdf: PDFDocumentProxy;
  pageNumber: number;
  clipHalf?: 'top' | 'bottom' | 'full';
  className?: string;
}> = ({ pdf, pageNumber, clipHalf = 'full', className = '' }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    let renderTask: { cancel: () => void } | null = null;

    async function render() {
      if (!canvasRef.current || pageNumber < 1 || pageNumber > pdf.numPages) return;
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetWidth = 1100;
        const scale = (targetWidth / baseViewport.width) * dpr;
        const viewport = page.getViewport({ scale });

        const offscreen = document.createElement('canvas');
        offscreen.width = viewport.width;
        offscreen.height = viewport.height;
        const offCtx = offscreen.getContext('2d');
        if (!offCtx) return;

        renderTask = page.render({ canvasContext: offCtx, viewport });
        await (renderTask as unknown as { promise: Promise<void> }).promise;
        if (cancelled || !canvasRef.current) return;

        const target = canvasRef.current;
        const ctx = target.getContext('2d');
        if (!ctx) return;

        if (clipHalf === 'top') {
          const halfH = Math.floor(viewport.height / 2);
          target.width = viewport.width;
          target.height = halfH;
          ctx.drawImage(offscreen, 0, 0, viewport.width, halfH, 0, 0, viewport.width, halfH);
        } else if (clipHalf === 'bottom') {
          const halfH = Math.floor(viewport.height / 2);
          const remH = viewport.height - halfH;
          target.width = viewport.width;
          target.height = remH;
          ctx.drawImage(offscreen, 0, halfH, viewport.width, remH, 0, 0, viewport.width, remH);
        } else {
          target.width = viewport.width;
          target.height = viewport.height;
          ctx.drawImage(offscreen, 0, 0);
        }
      } catch {
        // Ignore cancelled renders on rapid page flips
      }
    }

    render();
    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [pdf, pageNumber, clipHalf]);

  return (
    <canvas
      ref={canvasRef}
      className={`block max-w-full max-h-full w-auto h-auto bg-parchment shadow-sm ${className}`}
    />
  );
};

export const ScoreViewer: React.FC<ScoreViewerProps> = ({
  scoreId,
  scoreTitle,
  currentPage,
  totalPages,
  turnMode,
  preTurnNextHalf,
  onPagesLoaded,
  onPrevPage,
  onNextPage,
}) => {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let loadedDoc: PDFDocumentProxy | null = null;

    if (!scoreId) {
      setPdf(null);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);

    api
      .fetchPdfBytes(scoreId)
      .then((bytes) => pdfjsLib.getDocument({ data: bytes }).promise)
      .then((doc) => {
        if (!active) {
          doc.destroy().catch(() => {});
          return;
        }
        loadedDoc = doc;
        setPdf(doc);
        onPagesLoaded(doc.numPages);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'PDF 加载失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (loadedDoc) loadedDoc.destroy().catch(() => {});
    };
  }, [scoreId]);

  if (!scoreId) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-slate-400 px-6 text-center">
        <div className="w-16 h-16 rounded-2xl bg-slate-800/80 border border-slate-700 flex items-center justify-center mb-4 text-2xl">
          🎹
        </div>
        <h2 className="text-xl font-semibold text-slate-200 mb-2">选择一首乐谱开始练习</h2>
        <p className="text-sm max-w-md text-slate-400">
          点击左上角「曲库」抽屉，搜索公共曲库或我的曲库，或直接导入扫描版 PDF 乐谱。
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-slate-300">
        <div className="animate-pulse text-sm">正在加载《{scoreTitle}》乐谱...</div>
      </div>
    );
  }

  if (error || !pdf) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-rose-400 px-6 text-center">
        <p className="text-sm">{error || '未能加载乐谱文件'}</p>
      </div>
    );
  }

  const halfView = PageTurner.computeHalfPageView(currentPage, totalPages || pdf.numPages, preTurnNextHalf);

  return (
    <div className="relative w-full h-full flex items-center justify-center overflow-hidden bg-slate-900">
      {/* Left/Right tap zones for quick manual page turns on iPad */}
      <button
        type="button"
        aria-label="上一页"
        onClick={onPrevPage}
        className="absolute left-0 top-0 bottom-0 w-16 z-10 cursor-pointer focus:outline-none hover:bg-white/5 transition-colors"
      />
      <button
        type="button"
        aria-label="下一页"
        onClick={onNextPage}
        className="absolute right-0 top-0 bottom-0 w-16 z-10 cursor-pointer focus:outline-none hover:bg-white/5 transition-colors"
      />

      {turnMode === 'spread' ? (
        <div className="flex items-center justify-center gap-3 h-full w-full px-16 py-4">
          <div className="flex-1 h-full flex items-center justify-end">
            <PdfPageCanvas pdf={pdf} pageNumber={currentPage} className="rounded-lg shadow-2xl" />
          </div>
          {currentPage < pdf.numPages && (
            <div className="flex-1 h-full flex items-center justify-start">
              <PdfPageCanvas pdf={pdf} pageNumber={currentPage + 1} className="rounded-lg shadow-2xl" />
            </div>
          )}
        </div>
      ) : turnMode === 'half' ? (
        <div className="flex flex-col items-center justify-center h-full w-full px-10 py-3 gap-0">
          <div className="relative w-full flex-1 flex items-end justify-center overflow-hidden">
            <PdfPageCanvas
              pdf={pdf}
              pageNumber={halfView.topPage}
              clipHalf="top"
              className="rounded-t-lg shadow-2xl"
            />
            {halfView.isPreTurned && (
              <span className="absolute top-2 right-6 px-2.5 py-0.5 rounded-full bg-amber-500/90 text-slate-950 text-xs font-medium shadow">
                预翻：第 {halfView.topPage} 页上半
              </span>
            )}
          </div>
          <div className="w-full max-w-3xl h-0.5 bg-amber-400/70 shadow-sm z-10" />
          <div className="relative w-full flex-1 flex items-start justify-center overflow-hidden">
            <PdfPageCanvas
              pdf={pdf}
              pageNumber={halfView.bottomPage}
              clipHalf="bottom"
              className="rounded-b-lg shadow-2xl"
            />
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-center h-full w-full px-10 py-4">
          <PdfPageCanvas pdf={pdf} pageNumber={currentPage} className="rounded-lg shadow-2xl" />
        </div>
      )}
    </div>
  );
};
