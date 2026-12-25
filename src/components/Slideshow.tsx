"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Document, Page } from "react-pdf";
import type { PageCallback } from "react-pdf/dist/shared/types.js";
import { getNextSlide } from "@/app/slideshow/actions";
import { CATEGORIES } from "@/lib/display";
import type { Slide } from "@/lib/types";
import "@/lib/pdf-worker";
import { useFullscreen } from "@/lib/use-fullscreen";

// 1ページあたりの表示時間。資料全体の表示時間はこの時間 × ページ数になる。
const PAGE_MS = 20 * 1000;
// PDF の読み込みがこの時間内に終わらなければ次の資料へ送る。
const LOAD_TIMEOUT_MS = 60 * 1000;
// 資料が無い・取得に失敗したときに取り直すまでの間隔。
const RETRY_MS = 60 * 1000;
// PDF が開けなかった資料は表示時間の終わりを待たずに次へ送る。
const PDF_ERROR_SKIP_MS = 10 * 1000;

type Status = "loading" | "ready" | "empty" | "error";

function formatRemaining(ms: number) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export default function Slideshow() {
  const [slide, setSlide] = useState<Slide | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [startedAt, setStartedAt] = useState(0);
  // この時刻を過ぎたら次の資料へ進む（失敗時は再試行の時刻）。0 なので最初の1秒後の tick で開始する。
  const [deadline, setDeadline] = useState(0);
  const [now, setNow] = useState(0);
  const [numPages, setNumPages] = useState<number>();
  const [pageAspectRatio, setPageAspectRatio] = useState<number>();
  const [containerSize, setContainerSize] = useState<{
    width: number;
    height: number;
  }>();
  const containerRef = useRef<HTMLDivElement>(null);
  const {
    ref: rootRef,
    isFullscreen,
    enter: enterFullscreen,
    exit: exitFullscreen,
  } = useFullscreen<HTMLDivElement>();
  const advancingRef = useRef(false);
  // 送りボタンの「読み込み中」表示用（二重送りの防止自体は advancingRef で行う）。
  const [isAdvancing, setIsAdvancing] = useState(false);
  // 1秒ごとの tick から最新の値を読むための ref（state と同時に更新する）。
  const deadlineRef = useRef(0);
  const slideIdRef = useRef<string | null>(null);

  const scheduleAt = useCallback((time: number) => {
    deadlineRef.current = time;
    setDeadline(time);
  }, []);

  const advance = useCallback(async (fromId: string | null, direction: 1 | -1 = 1) => {
    if (advancingRef.current) return;
    advancingRef.current = true;
    setIsAdvancing(true);
    try {
      const next = await getNextSlide(fromId, direction);
      const fetchedAt = Date.now();
      setNow(fetchedAt);
      slideIdRef.current = next?.id ?? null;
      if (next) {
        setSlide(next);
        setNumPages(undefined);
        setStatus("ready");
        setStartedAt(fetchedAt);
        // ページ数が分かるまでの仮の期限。読み込み完了時に handlePdfLoad で決め直す。
        scheduleAt(fetchedAt + LOAD_TIMEOUT_MS);
      } else {
        setSlide(null);
        setStatus("empty");
        scheduleAt(fetchedAt + RETRY_MS);
      }
    } catch {
      // 表示中の資料があればそのまま出し続け、少し待って取り直す。
      const failedAt = Date.now();
      setNow(failedAt);
      setStatus((current) => (current === "ready" ? current : "error"));
      scheduleAt(failedAt + RETRY_MS);
    } finally {
      advancingRef.current = false;
      setIsAdvancing(false);
    }
  }, [scheduleAt]);

  // 読み込みにかかった時間で1ページ目が短くならないよう、表示時間は読み込み完了から数える。
  const handlePdfLoad = useCallback((loadedPages: number) => {
    const loadedAt = Date.now();
    setNumPages(loadedPages);
    setNow(loadedAt);
    setStartedAt(loadedAt);
    scheduleAt(loadedAt + PAGE_MS * loadedPages);
  }, [scheduleAt]);

  useEffect(() => {
    const timer = setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= deadlineRef.current) void advance(slideIdRef.current);
    }, 1000);
    return () => clearInterval(timer);
  }, [advance]);

  // 手動送り。送った資料の1ページ目からタイマーが始まる。
  // キーボード（矢印・PageUp/PageDown・スペース）でも、プレゼンのリモコンのように送れる。
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (["ArrowRight", "ArrowDown", "PageDown", " "].includes(e.key)) {
        e.preventDefault();
        void advance(slideIdRef.current, 1);
      } else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) {
        e.preventDefault();
        void advance(slideIdRef.current, -1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [advance]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0]?.contentRect ?? {};
      if (width && height) setContainerSize({ width, height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const elapsed = Math.max(0, now - startedAt);
  const pageNumber = numPages
    ? Math.min(numPages, Math.floor(elapsed / PAGE_MS) + 1)
    : 1;
  const remaining = deadline - now;
  const progress = numPages ? Math.min(1, elapsed / (PAGE_MS * numPages)) : 0;

  // ページ全体が画面に収まる幅（PdfViewer の scale=1 と同じ考え方）。
  const fitWidth =
    containerSize && pageAspectRatio
      ? Math.min(containerSize.width, containerSize.height * pageAspectRatio)
      : undefined;

  return (
    <div
      ref={rootRef}
      className={`flex min-h-0 flex-1 flex-col ${
        isFullscreen ? "fixed inset-0 z-50 bg-black" : "px-4 py-4"
      }`}
    >
      {/* 全画面中はヘッダーを隠し、終了ボタンと資料番号だけを重ねる（前後の送りボタンはスライドの左右に常に出す。自動送りはそのまま続く）。 */}
      {isFullscreen && (
        <>
          <button
            type="button"
            onClick={exitFullscreen}
            className="absolute right-3 top-3 z-10 rounded-md bg-black/50 px-3 py-1.5 text-sm text-zinc-200 opacity-60 hover:opacity-100"
          >
            全画面を終了
          </button>
          {slide && status === "ready" && (
            <div className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full bg-black/60 px-4 py-1.5 text-base text-zinc-200 tabular-nums">
              {slide.position} / {slide.total}
            </div>
          )}
        </>
      )}
      <header className={`${isFullscreen ? "hidden" : "flex"} shrink-0 flex-wrap items-center justify-between gap-3`}>
        <div className="min-w-0">
          {slide ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-sm text-zinc-500 dark:text-zinc-400">
                <span>{slide.departmentName}</span>
                {slide.category && (
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-medium ${CATEGORIES[slide.category].className}`}
                  >
                    {CATEGORIES[slide.category].label}
                  </span>
                )}
                {slide.is_new && (
                  <span className="rounded bg-blue-600 px-1.5 py-0.5 text-xs font-bold text-white">
                    NEW
                  </span>
                )}
              </div>
              <h1 className="mt-1 truncate text-xl font-semibold text-zinc-900 dark:text-zinc-50">
                {slide.title}
              </h1>
            </>
          ) : (
            <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-50">
              スライドショー
            </h1>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-3 text-sm text-zinc-600 dark:text-zinc-400">
          {slide && status === "ready" && (
            <>
              <span>
                資料 {slide.position} / {slide.total}
              </span>
              {numPages && numPages > 1 && (
                <span>
                  ページ {pageNumber} / {numPages}
                </span>
              )}
              {numPages && (
                <span className="tabular-nums">次まで {formatRemaining(remaining)}</span>
              )}
            </>
          )}
          <button
            type="button"
            onClick={enterFullscreen}
            className="rounded-md border border-zinc-300 px-3 py-1.5 dark:border-zinc-700"
          >
            全画面
          </button>
          <Link
            href="/"
            className="rounded-md bg-zinc-900 px-4 py-1.5 font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            ■ スライドショー停止
          </Link>
        </div>
      </header>

      <div
        ref={containerRef}
        className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden ${
          isFullscreen
            ? "bg-black"
            : "mt-4 rounded-lg border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
        }`}
      >
        {status === "ready" && slide && (
          <>
            <SlideNavButton
              direction={-1}
              large={isFullscreen}
              disabled={isAdvancing}
              onClick={() => void advance(slide.id, -1)}
            />
            <SlideNavButton
              direction={1}
              large={isFullscreen}
              disabled={isAdvancing}
              onClick={() => void advance(slide.id, 1)}
            />
          </>
        )}
        {status === "loading" && <p className="text-zinc-500">読み込み中...</p>}
        {status === "empty" && (
          <p className="text-zinc-500 dark:text-zinc-400">
            表示できる資料がありません。資料が掲示されると自動で始まります。
          </p>
        )}
        {status === "error" && (
          <p className="text-red-500">
            資料を取得できませんでした。しばらくすると再試行します。
          </p>
        )}
        {status === "ready" && slide && (
          <Document
            key={slide.id}
            file={slide.url}
            onLoadSuccess={({ numPages }) => handlePdfLoad(numPages)}
            onLoadError={() =>
              scheduleAt(Math.min(deadlineRef.current, Date.now() + PDF_ERROR_SKIP_MS))
            }
            loading={<div className="p-10 text-center text-zinc-500">読み込み中...</div>}
            error={
              <div className="p-10 text-center text-red-500">
                PDFを読み込めませんでした（まもなく次の資料へ進みます）
              </div>
            }
          >
            <Page
              pageNumber={pageNumber}
              width={fitWidth}
              renderTextLayer={false}
              renderAnnotationLayer={false}
              onLoadSuccess={(page: PageCallback) =>
                setPageAspectRatio(page.originalWidth / page.originalHeight)
              }
            />
          </Document>
        )}
      </div>

      {status === "ready" && (
        <div
          className={`h-1 shrink-0 overflow-hidden ${
            isFullscreen ? "bg-zinc-900" : "mt-3 rounded bg-zinc-200 dark:bg-zinc-800"
          }`}
        >
          <div
            className="h-full bg-zinc-500 transition-[width] duration-1000 ease-linear"
            style={{ width: `${progress * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}

// スライドの左右端に重ねる前後送りボタン。離れた位置やタッチ操作でも押しやすいよう大きめにする。
function SlideNavButton({
  direction,
  large,
  disabled,
  onClick,
}: {
  direction: 1 | -1;
  large: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  const isNext = direction === 1;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={isNext ? "次の資料" : "前の資料"}
      title={isNext ? "次の資料（→キー）" : "前の資料（←キー）"}
      className={`absolute top-1/2 z-10 flex -translate-y-1/2 flex-col items-center gap-1 rounded-2xl bg-zinc-900/60 text-white shadow-lg ring-1 ring-white/20 backdrop-blur-sm transition hover:bg-zinc-900/85 active:scale-95 disabled:cursor-wait disabled:opacity-40 ${
        isNext ? "right-3" : "left-3"
      } ${large ? "px-4 py-6" : "px-3 py-4"}`}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={large ? "h-12 w-12" : "h-9 w-9"}
      >
        <path d={isNext ? "M9 5l7 7-7 7" : "M15 5l-7 7 7 7"} />
      </svg>
      <span className={`font-medium ${large ? "text-base" : "text-sm"}`}>
        {isNext ? "次へ" : "前へ"}
      </span>
    </button>
  );
}
