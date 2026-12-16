import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  MapPin,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { CameraPreset, MatchHUDState, TacticalRecommendation, TacticalRole } from '../types/game';
import { BOX_DEPTH, BOX_WIDTH, GOAL_WIDTH, HALF_L, HALF_W, PITCH_LENGTH, PITCH_WIDTH } from '../config/pitchDimensions';

interface HoldButtonProps {
  title: string;
  onTick: () => void;
  children: React.ReactNode;
}

const HoldActionButton: React.FC<HoldButtonProps> = ({ title, onTick, children }) => {
  const timerRef = useRef<number | null>(null);
  const tickRef = useRef(onTick);
  tickRef.current = onTick;

  const stop = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => stop, []);

  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onPointerDown={(e) => {
        e.preventDefault();
        stop();
        tickRef.current();
        timerRef.current = window.setInterval(() => {
          tickRef.current();
        }, 28);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      className="p-2 rounded-md bg-slate-800 active:bg-sky-500 active:text-slate-950 text-slate-200 min-w-[40px] min-h-[40px] flex items-center justify-center touch-none"
    >
      {children}
    </button>
  );
};

interface MatchHUDProps {
  hud: MatchHUDState;
  cameraPreset: CameraPreset;
  soundEnabled: boolean;
  onSelectCamera: (preset: CameraPreset) => void;
  onTogglePause: () => void;
  onResetMatch: () => void;
  onCycleSpeed: () => void;
  onToggleSound: () => void;
  onOpenBookGame: () => void;
  onApplyRecommendations?: (recs: TacticalRecommendation[]) => void;
  onTouchPan: (dx: number, dz: number) => void;
  onTouchZoom: (delta: number) => void;
}

function formatMatchTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatShortRole(role: TacticalRole): string {
  if (role === 'FW_L' || role === 'FW_R') return 'FW';
  return role;
}

export const MatchHUD: React.FC<MatchHUDProps> = ({
  hud,
  cameraPreset,
  soundEnabled,
  onSelectCamera,
  onTogglePause,
  onResetMatch,
  onCycleSpeed,
  onToggleSound,
  onOpenBookGame,
  onApplyRecommendations,
  onTouchPan,
  onTouchZoom,
}) => {
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [showRadar, setShowRadar] = useState(true);
  const [expandedRadar, setExpandedRadar] = useState(false);
  const [appliedRecIds, setAppliedRecIds] = useState<string[]>([]);

  useEffect(() => {
    if (hud.phase !== 'FULLTIME') {
      setAppliedRecIds([]);
    }
  }, [hud.phase]);

  const shot = hud.lastShot;
  const pass = hud.lastPass;
  const showShotBar = shot && performance.now() - shot.timestamp < 3200;
  const showPassBar = pass && performance.now() - pass.timestamp < 2800;
  const radarPlayers = hud.radarPlayers ?? [];
  const ballPos = hud.ballPos ?? { x: 0, z: 0 };
  const leftGoalHome = hud.half === 1;
  const recs = hud.tacticalRecommendations ?? [];
  const teamTel = hud.teamTelemetry;

  return (
    <div className="pointer-events-none fixed inset-0 z-20 flex flex-col justify-between p-3 sm:p-4">
      {/* Top Bar: Scoreboard + Utility Controls */}
      <div className="flex items-start justify-between gap-2">
        {/* Top-Left Scoreboard & Referee Call */}
        <div className="pointer-events-auto flex flex-col gap-1.5">
          <div className="flex items-center bg-slate-950/90 border border-slate-700/80 rounded-lg overflow-hidden shadow-lg">
            <div className="flex items-center gap-2 px-3 py-1.5 bg-blue-600/90 text-white font-display font-bold text-xs sm:text-sm">
              <span>XANH</span>
              <span className="font-mono-num tabular-nums text-base sm:text-lg">{hud.homeScore}</span>
            </div>
            <div className="px-2.5 py-1.5 font-mono-num tabular-nums text-xs sm:text-sm font-bold text-slate-100 bg-slate-900 whitespace-nowrap">
              <span className="text-amber-300 mr-1.5">H{hud.half}</span>
              {formatMatchTime(hud.clockSec)}
            </div>
            <div className="flex items-center gap-2 px-3 py-1.5 bg-red-600/90 text-white font-display font-bold text-xs sm:text-sm">
              <span className="font-mono-num tabular-nums text-base sm:text-lg">{hud.awayScore}</span>
              <span>ĐỎ</span>
            </div>
          </div>

          <div
            className={`px-2.5 py-1 rounded-md border text-xs font-medium max-w-[290px] truncate ${
              hud.refereeCallType === 'goal'
                ? 'bg-emerald-950/95 border-emerald-500 text-emerald-300'
                : hud.refereeCallType === 'foul'
                  ? 'bg-amber-950/95 border-amber-500 text-amber-300'
                  : hud.refereeCallType === 'setpiece'
                    ? 'bg-sky-950/95 border-sky-500 text-sky-300'
                    : 'bg-slate-950/88 border-slate-800 text-slate-300'
            }`}
          >
            {hud.refereeCall}
          </div>

          {showRadar && radarPlayers.length > 0 && (
            <div
              data-testid="live-position-radar"
              className={`bg-slate-950/92 border border-slate-700/90 rounded-lg p-1.5 shadow-xl transition-all ${
                expandedRadar ? 'w-[276px] sm:w-[340px]' : 'w-[188px] sm:w-[228px]'
              }`}
            >
              <div className="flex items-center justify-between gap-1 px-1 pb-1 text-[10px] font-semibold text-slate-300">
                <div className="flex items-center gap-1.5 truncate">
                  <span className="inline-block w-2 h-2 rounded-full bg-blue-500 shrink-0" />
                  <span className="text-sky-300">
                    {leftGoalHome ? 'Xanh →' : '← Xanh'}
                  </span>
                  <span className="text-slate-600">·</span>
                  <span className="text-rose-300">
                    {leftGoalHome ? '← Đỏ' : 'Đỏ →'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setExpandedRadar((e) => !e)}
                  title={expandedRadar ? 'Thu gọn bản đồ' : 'Phóng to bản đồ'}
                  aria-label={expandedRadar ? 'Thu gọn bản đồ' : 'Phóng to bản đồ'}
                  className="p-0.5 rounded hover:bg-slate-800 text-slate-300 hover:text-white shrink-0"
                >
                  {expandedRadar ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                </button>
              </div>

              <svg
                viewBox={`${-HALF_L - 1.8} ${-HALF_W - 1.6} ${PITCH_LENGTH + 3.6} ${PITCH_WIDTH + 3.2}`}
                className="w-full h-auto block rounded bg-emerald-950 border border-emerald-800/80"
                role="img"
                aria-label="Bản đồ vị trí tất cả cầu thủ trên sân"
              >
                {/* Turf stripes */}
                <rect x={-HALF_L} y={-HALF_W} width={PITCH_LENGTH} height={PITCH_WIDTH} fill="#0b3b24" />
                <rect x={-HALF_L + 6} y={-HALF_W} width={6} height={PITCH_WIDTH} fill="#0d442a" />
                <rect x={0} y={-HALF_W} width={6} height={PITCH_WIDTH} fill="#0d442a" />
                <rect x={HALF_L - 6} y={-HALF_W} width={6} height={PITCH_WIDTH} fill="#0d442a" />

                {/* Pitch markings */}
                <rect
                  x={-HALF_L}
                  y={-HALF_W}
                  width={PITCH_LENGTH}
                  height={PITCH_WIDTH}
                  fill="none"
                  stroke="#a7f3d0"
                  strokeOpacity={0.55}
                  strokeWidth={0.22}
                />
                <line
                  x1={0}
                  y1={-HALF_W}
                  x2={0}
                  y2={HALF_W}
                  stroke="#a7f3d0"
                  strokeOpacity={0.55}
                  strokeWidth={0.2}
                />
                <circle
                  cx={0}
                  cy={0}
                  r={3.2}
                  fill="none"
                  stroke="#a7f3d0"
                  strokeOpacity={0.55}
                  strokeWidth={0.2}
                />
                <circle cx={0} cy={0} r={0.28} fill="#a7f3d0" fillOpacity={0.75} />

                {/* Penalty boxes */}
                <rect
                  x={-HALF_L}
                  y={-BOX_WIDTH / 2}
                  width={BOX_DEPTH}
                  height={BOX_WIDTH}
                  fill="none"
                  stroke="#a7f3d0"
                  strokeOpacity={0.48}
                  strokeWidth={0.2}
                />
                <rect
                  x={HALF_L - BOX_DEPTH}
                  y={-BOX_WIDTH / 2}
                  width={BOX_DEPTH}
                  height={BOX_WIDTH}
                  fill="none"
                  stroke="#a7f3d0"
                  strokeOpacity={0.48}
                  strokeWidth={0.2}
                />

                {/* Goal mouths colored by defending team in current half */}
                <rect
                  x={-HALF_L - 1.1}
                  y={-GOAL_WIDTH / 2}
                  width={1.1}
                  height={GOAL_WIDTH}
                  fill={leftGoalHome ? '#2563eb' : '#dc2626'}
                  fillOpacity={0.45}
                  stroke={leftGoalHome ? '#93c5fd' : '#fca5a5'}
                  strokeWidth={0.22}
                />
                <rect
                  x={HALF_L}
                  y={-GOAL_WIDTH / 2}
                  width={1.1}
                  height={GOAL_WIDTH}
                  fill={leftGoalHome ? '#dc2626' : '#2563eb'}
                  fillOpacity={0.45}
                  stroke={leftGoalHome ? '#fca5a5' : '#93c5fd'}
                  strokeWidth={0.22}
                />

                {/* All 10 players */}
                {radarPlayers.map((pl) => {
                  const isHome = pl.team === 'home';
                  const isGK = pl.role === 'GK';
                  const fill = isHome
                    ? isGK
                      ? '#0284c7'
                      : '#2563eb'
                    : isGK
                      ? '#b91c1c'
                      : '#ef4444';
                  const stroke = pl.hasBall
                    ? '#facc15'
                    : isHome
                      ? '#bae6fd'
                      : '#fecaca';
                  return (
                    <g key={pl.id} transform={`translate(${pl.x}, ${pl.z})`}>
                      {pl.hasBall && (
                        <circle
                          cx={0}
                          cy={0}
                          r={1.78}
                          fill="none"
                          stroke="#facc15"
                          strokeOpacity={0.9}
                          strokeWidth={0.28}
                        />
                      )}
                      <circle
                        cx={0}
                        cy={0}
                        r={1.25}
                        fill={fill}
                        stroke={stroke}
                        strokeWidth={pl.hasBall ? 0.34 : 0.24}
                      />
                      <text
                        x={0}
                        y={0.42}
                        textAnchor="middle"
                        fontSize={1.26}
                        fontWeight={800}
                        fill="#ffffff"
                        style={{ fontFamily: 'JetBrains Mono, monospace' }}
                      >
                        {pl.number}
                      </text>
                      <text
                        x={0}
                        y={2.32}
                        textAnchor="middle"
                        fontSize={1.0}
                        fontWeight={700}
                        fill={isHome ? '#bae6fd' : '#fecaca'}
                        stroke="#020617"
                        strokeWidth={0.28}
                        paintOrder="stroke"
                      >
                        {formatShortRole(pl.role)}
                      </text>
                    </g>
                  );
                })}

                {/* Ball */}
                <g transform={`translate(${ballPos.x}, ${ballPos.z})`}>
                  <circle cx={0} cy={0} r={0.95} fill="#fde047" fillOpacity={0.35} />
                  <circle cx={0} cy={0} r={0.58} fill="#ffffff" stroke="#0f172a" strokeWidth={0.24} />
                </g>
              </svg>
            </div>
          )}
        </div>

        {/* Top-Right Action Buttons */}
        <div className="pointer-events-auto flex items-center gap-1.5 flex-wrap justify-end">
          <button
            type="button"
            onClick={() => setShowRadar((s) => !s)}
            className={`flex items-center gap-1.5 px-2.5 py-2 rounded-lg border text-xs font-semibold transition-transform active:scale-95 min-h-[40px] whitespace-nowrap shrink-0 ${
              showRadar
                ? 'bg-emerald-600/90 hover:bg-emerald-500 border-emerald-400 text-white'
                : 'bg-slate-900/95 hover:bg-slate-800 border-slate-700 text-slate-300'
            }`}
            aria-label="Vị trí"
            title="Ẩn/hiện bản đồ vị trí tất cả cầu thủ"
          >
            <MapPin className="w-4 h-4" />
            <span>Vị trí</span>
          </button>

          <button
            onClick={onOpenBookGame}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-lg transition-transform active:scale-95 min-h-[40px] whitespace-nowrap shrink-0"
          >
            <BookOpen className="w-4 h-4" />
            <span>BookGame</span>
          </button>

          <button
            onClick={onResetMatch}
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg bg-slate-900/95 hover:bg-slate-800 border border-slate-700 text-slate-100 text-xs font-semibold transition-transform active:scale-95 min-h-[40px] whitespace-nowrap shrink-0"
            aria-label="Chơi lại"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Chơi lại</span>
          </button>

          <button
            onClick={onTogglePause}
            className="p-2 rounded-lg bg-slate-900/95 hover:bg-slate-800 border border-slate-700 text-slate-100 transition-transform active:scale-95 min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            aria-label={hud.isPaused ? 'Tiếp tục' : 'Tạm dừng'}
          >
            {hud.isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
          </button>

          <button
            onClick={onCycleSpeed}
            className="px-2.5 py-2 rounded-lg bg-slate-900/95 hover:bg-slate-800 border border-slate-700 text-slate-100 font-mono-num tabular-nums text-xs font-bold min-h-[40px] min-w-[42px] whitespace-nowrap shrink-0"
          >
            {hud.simSpeed}x
          </button>

          <button
            onClick={onToggleSound}
            className="p-2 rounded-lg bg-slate-900/95 hover:bg-slate-800 border border-slate-700 text-slate-100 min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            aria-label="Âm thanh"
          >
            {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4 text-slate-500" />}
          </button>
        </div>
      </div>

      {/* Halftime Break Overlay */}
      {hud.phase === 'HALFTIME' && (
        <div className="pointer-events-none self-center bg-slate-950/92 border border-amber-500/60 rounded-xl px-6 py-4 text-center shadow-2xl max-w-xs w-full">
          <div className="text-xs font-semibold uppercase tracking-wider text-amber-400">
            Hết Hiệp 1 · Nghỉ giữa hiệp
          </div>
          <div className="mt-1.5 flex items-center justify-center gap-4 font-display text-xl font-bold text-white tabular-nums">
            <span className="text-sky-400">XANH {hud.homeScore}</span>
            <span className="text-slate-500">—</span>
            <span className="text-rose-400">{hud.awayScore} ĐỎ</span>
          </div>
          <p className="mt-1 text-xs text-slate-300">
            Hai đội đang đổi sân chuẩn bị bước vào Hiệp 2 (
            {Number.isInteger(hud.halfDurationSec / 60)
              ? `${hud.halfDurationSec / 60} phút`
              : formatMatchTime(hud.halfDurationSec)}
            )
          </p>
        </div>
      )}

      {/* Fulltime Overlay */}
      {hud.phase === 'FULLTIME' && (
        <div
          data-testid="fulltime-summary-panel"
          className="pointer-events-auto self-center bg-slate-950/96 border border-slate-700 rounded-xl px-5 py-4 text-left shadow-2xl max-w-md w-full max-h-[78dvh] overflow-y-auto"
        >
          <div className="text-center">
            <div className="text-xs font-semibold uppercase tracking-wider text-amber-400">
              Hết giờ thi đấu (2 Hiệp)
            </div>
            <div className="mt-1.5 flex items-center justify-center gap-4 font-display text-2xl font-bold text-white tabular-nums">
              <span className="text-sky-400">XANH {hud.homeScore}</span>
              <span className="text-slate-500">—</span>
              <span className="text-rose-400">{hud.awayScore} ĐỎ</span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Ghi chú sút, chuyền & rê bóng AI vẫn được giữ lại khi đấu trận mới.
            </p>
          </div>

          {teamTel && (
            <div className="mt-3 pt-3 border-t border-slate-800/80 grid grid-cols-2 gap-3 text-[11px] tabular-nums">
              <div>
                <div className="font-semibold text-sky-400">Đội Xanh (Home)</div>
                <div className="text-slate-300 mt-0.5">
                  Chuyền: {teamTel.home.passAccuracyPct}% · Mất giữa sân: {teamTel.home.midfieldTurnovers}
                </div>
                <div className="text-slate-400">
                  Dính phản công: {teamTel.home.countersConceded} · Thể lực TB: {teamTel.home.avgStaminaPct}%
                </div>
              </div>
              <div>
                <div className="font-semibold text-rose-400">Đội Đỏ (Away)</div>
                <div className="text-slate-300 mt-0.5">
                  Chuyền: {teamTel.away.passAccuracyPct}% · Mất giữa sân: {teamTel.away.midfieldTurnovers}
                </div>
                <div className="text-slate-400">
                  Dính phản công: {teamTel.away.countersConceded} · Thể lực TB: {teamTel.away.avgStaminaPct}%
                </div>
              </div>
            </div>
          )}

          {recs.length > 0 && (
            <div className="mt-3 pt-3 border-t border-slate-800/80">
              <div className="flex items-center justify-between gap-2 mb-2">
                <span className="text-xs font-bold text-slate-100">Gợi ý chỉnh chiến thuật</span>
                {onApplyRecommendations && (
                  <button
                    type="button"
                    onClick={() => {
                      onApplyRecommendations(recs);
                      setAppliedRecIds(recs.map((r) => r.id));
                    }}
                    className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-slate-950 font-bold text-[11px] whitespace-nowrap shrink-0 min-h-[32px]"
                  >
                    Áp dụng tất cả
                  </button>
                )}
              </div>
              <div className="divide-y divide-slate-800/80">
                {recs.slice(0, 3).map((rec) => {
                  const isApplied = appliedRecIds.includes(rec.id);
                  return (
                    <div key={rec.id} className="py-2 flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-100 leading-snug">{rec.title}</div>
                        <div className="text-[11px] text-slate-400 leading-snug mt-0.5">{rec.reason}</div>
                        <div className="text-[11px] font-mono-num tabular-nums text-amber-300 mt-0.5">
                          {rec.targetLabel}: {rec.currentValue}
                          {rec.unit ?? ''} → {rec.suggestedValue}
                          {rec.unit ?? ''}
                        </div>
                      </div>
                      {onApplyRecommendations && (
                        <button
                          type="button"
                          disabled={isApplied}
                          onClick={() => {
                            onApplyRecommendations([rec]);
                            setAppliedRecIds((prev) => (prev.includes(rec.id) ? prev : [...prev, rec.id]));
                          }}
                          className={`px-2.5 py-1.5 rounded-md text-[11px] font-bold whitespace-nowrap shrink-0 min-h-[36px] flex items-center gap-1 ${
                            isApplied
                              ? 'bg-slate-800 text-emerald-400 cursor-default'
                              : 'bg-sky-500 hover:bg-sky-400 text-slate-950'
                          }`}
                        >
                          {isApplied && <Check className="w-3.5 h-3.5" />}
                          <span>{isApplied ? 'Đã áp dụng' : 'Áp dụng'}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={onResetMatch}
              className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition-colors min-h-[44px] whitespace-nowrap"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Chơi lại trận mới</span>
            </button>
            <button
              type="button"
              onClick={onOpenBookGame}
              className="px-3.5 py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 font-semibold text-xs sm:text-sm transition-colors min-h-[44px] whitespace-nowrap shrink-0 flex items-center gap-1.5"
            >
              <BookOpen className="w-4 h-4 text-amber-400" />
              <span>BookGame</span>
            </button>
          </div>
        </div>
      )}

      {/* Bottom Area: Separate AI Pass & Shot Power Bars + Collapsible Camera Dock + Mobile Zoom/Pan */}
      <div className="flex flex-col items-center gap-2">
        {(showPassBar || showShotBar) && (
          <div className="flex flex-wrap items-end justify-center gap-2 max-w-full">
            {showPassBar && pass && (
              <div className="bg-slate-950/92 border border-slate-700/90 rounded-lg px-3 py-2 w-64 sm:w-72 shadow-xl">
                <div className="flex items-center justify-between text-[11px] font-semibold mb-1 gap-2">
                  <span className={`truncate ${pass.team === 'home' ? 'text-sky-400' : 'text-red-400'}`}>
                    Lực Chuyền · {pass.passStyleLabel}
                  </span>
                  <span className="font-mono-num tabular-nums text-slate-200 shrink-0">
                    {pass.powerPct}% · {pass.tier === 'LIGHT' ? 'Nhẹ' : pass.tier === 'MEDIUM' ? 'TB' : 'Cao'}
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-150 ${
                      pass.tier === 'LIGHT'
                        ? 'bg-emerald-400'
                        : pass.tier === 'MEDIUM'
                          ? 'bg-cyan-400'
                          : 'bg-orange-500'
                    }`}
                    style={{ width: `${pass.powerPct}%` }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-slate-400 mt-1 tabular-nums gap-2">
                  <span>Chuẩn: {pass.accuracyPct}% · {pass.distanceMeters}m</span>
                  <span>{pass.isLoft ? 'Chuyền bổng' : 'Chuyền sệt'} · {pass.foot === 'left' ? 'Trái' : 'Phải'}</span>
                </div>
              </div>
            )}

            {showShotBar && shot && (
              <div className="bg-slate-950/92 border border-slate-700 rounded-lg px-3 py-2 w-72 sm:w-80 shadow-xl">
                <div className="flex items-center justify-between text-[11px] font-semibold mb-1 gap-2">
                  <span className={`truncate ${shot.team === 'home' ? 'text-sky-400' : 'text-red-400'}`}>
                    Lực Sút · {shot.isOneTouch ? '1 Chạm · ' : ''}
                    {shot.shotStyleLabel ||
                      (shot.tier === 'LIGHT' ? 'Nhẹ' : shot.tier === 'MEDIUM' ? 'Trung bình' : 'Cao')}
                    {shot.curveDirection && shot.curveDirection !== 'NONE'
                      ? ` (${shot.curveDirection === 'LEFT' ? 'Xoáy trái' : 'Xoáy phải'})`
                      : ''}
                  </span>
                  <span className="font-mono-num tabular-nums text-slate-200 shrink-0">
                    {shot.powerPct}% · {shot.foot === 'left' ? 'Trái' : 'Phải'}
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-150 ${
                      shot.tier === 'LIGHT'
                        ? 'bg-emerald-400'
                        : shot.tier === 'MEDIUM'
                          ? 'bg-amber-400'
                          : 'bg-rose-500'
                    }`}
                    style={{ width: `${shot.powerPct}%` }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-slate-400 mt-1 tabular-nums gap-2">
                  <span className="truncate">
                    Chuẩn: {shot.accuracyPct}%
                    {typeof shot.goalProbPct === 'number' ? ` · Góc mở: ${shot.goalProbPct}%` : ''}
                    {!shot.bestCornerLabel?.includes('·') && shot.shotHeightMode
                      ? ` · ${shot.shotHeightMode === 'LOW' ? 'Thấp' : shot.shotHeightMode === 'HIGH' ? 'Cao/Xà' : 'Tầm TB'}`
                      : ''}
                  </span>
                  <span className="shrink-0 truncate max-w-[58%]">
                    {shot.bestCornerLabel ? `${shot.bestCornerLabel} · ` : ''}
                    {shot.postureAligned ? 'Đúng tư thế' : 'Lệch tư thế'}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Collapsible Unified Camera & AI Focus Dock */}
        <div className="pointer-events-auto flex flex-col items-center max-w-full">
          <button
            onClick={() => setDockCollapsed((c) => !c)}
            className="flex items-center gap-1 px-3 py-1 rounded-t-lg bg-slate-900/95 border border-b-0 border-slate-700 text-[11px] font-semibold text-slate-300 hover:text-white whitespace-nowrap"
          >
            {dockCollapsed ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            <span>{dockCollapsed ? 'Mở Camera' : 'Thu gọn'}</span>
          </button>

          {!dockCollapsed && (
            <div className="flex flex-wrap items-center justify-center gap-2 bg-slate-950/92 border border-slate-700/90 rounded-xl px-3 py-2 shadow-2xl">
              {/* Camera Mode Presets */}
              <div className="flex items-center gap-1 overflow-x-auto">
                {(
                  [
                    { id: 'BROADCAST', label: 'Truyền hình' },
                    { id: 'TACTICAL', label: 'Chiến thuật' },
                    { id: 'PITCH_SIDE', label: 'Sát sân' },
                    { id: 'FOLLOW_BALL', label: 'Theo bóng' },
                    { id: 'FREE_ORBIT', label: 'Tự do' },
                  ] as const
                ).map((cam) => (
                  <button
                    key={cam.id}
                    onClick={() => onSelectCamera(cam.id)}
                    className={`px-2.5 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors min-h-[36px] ${
                      cameraPreset === cam.id
                        ? 'bg-sky-500 text-slate-950'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {cam.label}
                  </button>
                ))}
              </div>

              {/* Android / Free Camera 4-Way Pan & Zoom Touch Controls */}
              <div className="flex items-center gap-1 border-l border-slate-800 pl-2">
                <HoldActionButton title="Di chuyển trái" onTick={() => onTouchPan(-0.65, 0)}>
                  <ArrowLeft className="w-4 h-4" />
                </HoldActionButton>
                <HoldActionButton title="Tiến lên" onTick={() => onTouchPan(0, -0.65)}>
                  <ArrowUp className="w-4 h-4" />
                </HoldActionButton>
                <HoldActionButton title="Lùi xuống" onTick={() => onTouchPan(0, 0.65)}>
                  <ArrowDown className="w-4 h-4" />
                </HoldActionButton>
                <HoldActionButton title="Di chuyển phải" onTick={() => onTouchPan(0.65, 0)}>
                  <ArrowRight className="w-4 h-4" />
                </HoldActionButton>
                <HoldActionButton title="Phóng to" onTick={() => onTouchZoom(-0.85)}>
                  <ZoomIn className="w-4 h-4" />
                </HoldActionButton>
                <HoldActionButton title="Thu nhỏ" onTick={() => onTouchZoom(0.85)}>
                  <ZoomOut className="w-4 h-4" />
                </HoldActionButton>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
