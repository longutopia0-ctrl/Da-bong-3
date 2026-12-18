import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Check, ChevronDown, ChevronRight, RotateCcw, Save, Sparkles, Trash2, X } from 'lucide-react';
import {
  AIDribbleNote,
  AIPassNote,
  AIShotNote,
  BookGameConfig,
  DribbleStyle,
  GKSkillCategory,
  GKSkillNote,
  PassStyle,
  ShotStyle,
  ShotTelemetry,
  StyleOutcomeStat,
  TacticalRecommendation,
  TeamId,
  TeamTacticalSummary,
} from '../types/game';
import {
  BOOKGAME_DOCUMENTATION,
  DEFAULT_BOOKGAME_CONFIG,
  DRIBBLE_STYLE_CATALOG,
  DRIBBLE_STYLE_LABELS,
  GK_SKILL_CATALOG,
  PASS_STYLE_CATALOG,
  PASS_STYLE_LABELS,
  SHOT_STYLE_CATALOG,
  SHOT_STYLE_LABELS,
} from '../config/bookGameDefaults';

interface BookGameModalProps {
  isOpen: boolean;
  config: BookGameConfig;
  shotNotesByTeam: Record<TeamId, AIShotNote[]>;
  passNotesByTeam: Record<TeamId, AIPassNote[]>;
  dribbleNotesByTeam: Record<TeamId, AIDribbleNote[]>;
  gkNotesByTeam: Record<TeamId, GKSkillNote[]>;
  lastShot?: ShotTelemetry | null;
  tacticalRecommendations?: TacticalRecommendation[];
  teamTelemetry?: Record<TeamId, TeamTacticalSummary>;
  onChange: (next: BookGameConfig) => void;
  onApplyRecommendations?: (recs: TacticalRecommendation[]) => void;
  onDeleteShotNote: (team: TeamId, situationKey: string) => void;
  onClearShotNotes: (team: TeamId) => void;
  onDeletePassNote: (team: TeamId, situationKey: string) => void;
  onClearPassNotes: (team: TeamId) => void;
  onDeleteDribbleNote: (team: TeamId, situationKey: string) => void;
  onClearDribbleNotes: (team: TeamId) => void;
  onDeleteGKNote: (team: TeamId, category: GKSkillCategory) => void;
  onClearGKNotes: (team: TeamId) => void;
  onSave: () => void;
  onClose: () => void;
}

type BookTab = 'shots' | 'passes' | 'dribbles' | 'gk' | 'sliders' | 'docs';
type TuningSectionKey = 'outfield' | 'gk' | 'referee' | 'physics';

interface SliderRowProps {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  formatValue?: (val: number) => string;
  onChange: (val: number) => void;
}

const SliderRow: React.FC<SliderRowProps> = ({
  label,
  hint,
  value,
  min,
  max,
  step,
  unit = '',
  formatValue,
  onChange,
}) => (
  <div className="py-3 px-3.5 border-b border-slate-800/80 last:border-b-0 flex flex-col gap-1.5">
    <div className="flex items-center justify-between gap-3">
      <span className="text-[13px] font-semibold text-slate-100 leading-snug">{label}</span>
      <span className="font-mono-num tabular-nums text-xs font-bold text-amber-400 shrink-0">
        {formatValue ? formatValue(value) : `${Number.isInteger(step) ? value : value.toFixed(2)}${unit}`}
      </span>
    </div>
    <p className="text-[11px] text-slate-400 leading-snug">{hint}</p>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(parseFloat(e.target.value))}
      className="w-full accent-amber-500 cursor-pointer h-2 mt-0.5"
    />
  </div>
);

interface BaseBehaviorNote<TStyle extends string> {
  version?: number;
  situationKey: string;
  situationLabel: string;
  status: 'ACTIVE' | 'AVOID_FAILED';
  activeStyle: TStyle;
  avoidStyles: TStyle[];
  points: number;
  skillXp?: number;
  emaSuccessRate?: number;
  speedAdjustMult?: number;
  successCount: number;
  failCount: number;
  failStreak: number;
  lastUpdatedAt: number;
  styleStats?: Partial<Record<TStyle, StyleOutcomeStat>>;
}

export type NoteKind = 'shot' | 'pass' | 'dribble';
export type ShotNoteFilter = 'ALL' | 'APPLIED' | 'NEEDS_WORK';
export type ShotNoteGroupKey = 'CLOSE' | 'BOX_EDGE' | 'LONG_RANGE' | 'AERIAL' | 'OTHER';

export const SHOT_NOTE_GROUP_META: { key: ShotNoteGroupKey; title: string; subtitle: string }[] = [
  { key: 'CLOSE', title: 'Cận thành (<7.5m)', subtitle: 'Dứt điểm gần khung thành' },
  { key: 'BOX_EDGE', title: 'Rìa vòng cấm (7.5–13.5m)', subtitle: 'Cứa lòng, sút sệt & tuyến hai' },
  { key: 'LONG_RANGE', title: 'Sút xa (>13.5m)', subtitle: 'Gom gọn giữa sân & ngoài tuyến' },
  { key: 'AERIAL', title: 'Đánh đầu & Vô-lê', subtitle: 'Bóng bổng (>=1.15m) & bóng nảy (>=0.42m)' },
  { key: 'OTHER', title: 'Tình huống khác', subtitle: 'Ghi chú mở rộng / tùy chỉnh' },
];

export function getShotNoteGroup(note: Pick<AIShotNote, 'situationKey'>): ShotNoteGroupKey {
  if (note.situationKey.endsWith('|HEADER') || note.situationKey.endsWith('|VOLLEY')) {
    return 'AERIAL';
  }
  if (note.situationKey.startsWith('CLOSE|')) return 'CLOSE';
  if (note.situationKey.startsWith('BOX_EDGE|')) return 'BOX_EDGE';
  if (note.situationKey.startsWith('LONG_RANGE|')) return 'LONG_RANGE';
  return 'OTHER';
}

export function filterShotNotes(notes: readonly AIShotNote[], filter: ShotNoteFilter): AIShotNote[] {
  if (filter === 'ALL') return [...notes];
  if (filter === 'APPLIED') return notes.filter((n) => isNoteAppliedByAI(n, 'shot'));
  return notes.filter((n) => !isNoteAppliedByAI(n, 'shot'));
}

export function isNoteAppliedByAI<TStyle extends string>(
  note: BaseBehaviorNote<TStyle>,
  kind: NoteKind
): boolean {
  const pts = note.points ?? 0;
  if (kind === 'shot') {
    const isAerial =
      note.situationKey.endsWith('|HEADER') || note.situationKey.endsWith('|VOLLEY');
    if (!isAerial && note.activeStyle === 'VOLLEY_HEADER') {
      return false;
    }
    return note.status === 'ACTIVE' && pts > 0 && note.failStreak === 0;
  }
  if (kind === 'pass') {
    const hasSpeedCalibration =
      typeof note.speedAdjustMult === 'number' &&
      Number.isFinite(note.speedAdjustMult) &&
      Math.abs(note.speedAdjustMult - 1) >= 0.02;
    return (note.status === 'ACTIVE' && pts > 0 && note.failStreak === 0) || hasSpeedCalibration;
  }
  return note.status === 'ACTIVE' && pts > 0 && note.failStreak === 0;
}

export function aggregateCatalogStyleStats<
  TStyle extends string,
  TNote extends BaseBehaviorNote<TStyle>,
>(catalog: readonly { style: TStyle }[], notes: readonly TNote[]) {
  const counts = new Map<TStyle, { ok: number; fail: number }>();
  for (const entry of catalog) {
    counts.set(entry.style, { ok: 0, fail: 0 });
  }
  for (const note of notes) {
    if (note.styleStats) {
      for (const [styleKey, stat] of Object.entries(note.styleStats) as [
        TStyle,
        StyleOutcomeStat | undefined,
      ][]) {
        if (!stat) continue;
        const bucket = counts.get(styleKey);
        if (bucket) {
          bucket.ok += Math.max(0, Math.round(stat.successCount || 0));
          bucket.fail += Math.max(0, Math.round(stat.failCount || 0));
        }
      }
    } else if (note.avoidStyles.length === 0 && note.status === 'ACTIVE') {
      const bucket = counts.get(note.activeStyle);
      if (bucket) {
        bucket.ok += note.successCount;
        bucket.fail += note.failCount;
      }
    }
  }
  return counts;
}

interface CatalogEntryLike<TStyle extends string> {
  style: TStyle;
  title: string;
  tierLabel: string;
  trigger: string;
  trajectory: string;
}

interface GroupedNotesSection<TNote> {
  key: string;
  title: string;
  subtitle?: string;
  notes: TNote[];
  isOpen: boolean;
  onToggle: () => void;
}

interface BehaviorNotesTabProps<
  TStyle extends string,
  TNote extends BaseBehaviorNote<TStyle>,
> {
  noteKind: NoteKind;
  catalog: readonly CatalogEntryLike<TStyle>[];
  catalogHeading: string;
  catalogSubheading: string;
  trajectoryLabel: string;
  tierAccentClass: string;
  statSuccessWord: string;
  statFailWord: string;
  styleLabels: Record<TStyle, string>;
  notes: TNote[];
  allNotesForCatalog?: TNote[];
  notesHeading: string;
  notesDescription: string;
  emptyText: string;
  filteredEmptyText?: string;
  headerControls?: React.ReactNode;
  groupedSections?: GroupedNotesSection<TNote>[];
  pointsTextClass: string;
  pointsUnitLabel: string;
  noteStatSuccessWord: string;
  noteStatFailWord: string;
  barMidColorClass: string;
  barLowColorClass: string;
  activeStyleLabel: string;
  activeStyleValueClass: string;
  avoidPrefixText: string;
  applyBadgeClass: string;
  deleteAriaPrefix: string;
  recentStyle?: TStyle | null;
  getStatusLabel: (note: TNote, pts: number) => string;
  renderExtraDetails: (note: TNote) => React.ReactNode;
  onClear: () => void;
  onDelete: (situationKey: string) => void;
}

function BehaviorNotesTab<
  TStyle extends string,
  TNote extends BaseBehaviorNote<TStyle>,
>({
  noteKind,
  catalog,
  catalogHeading,
  catalogSubheading,
  trajectoryLabel,
  tierAccentClass,
  statSuccessWord,
  statFailWord,
  styleLabels,
  notes,
  allNotesForCatalog,
  notesHeading,
  notesDescription,
  emptyText,
  filteredEmptyText,
  headerControls,
  groupedSections,
  pointsTextClass,
  pointsUnitLabel,
  noteStatSuccessWord,
  noteStatFailWord,
  barMidColorClass,
  barLowColorClass,
  activeStyleLabel,
  activeStyleValueClass,
  avoidPrefixText,
  applyBadgeClass,
  deleteAriaPrefix,
  recentStyle,
  getStatusLabel,
  renderExtraDetails,
  onClear,
  onDelete,
}: BehaviorNotesTabProps<TStyle, TNote>) {
  const catalogNotes = allNotesForCatalog ?? notes;
  const styleStats = useMemo(() => aggregateCatalogStyleStats(catalog, catalogNotes), [catalog, catalogNotes]);

  const renderNoteRow = (note: TNote) => {
    const isActive = note.status === 'ACTIVE';
    const avoidText = note.avoidStyles.map((s) => styleLabels[s]).join(', ');
    const pts = note.points ?? Math.min(10, note.successCount * 2);

    return (
      <div
        key={note.situationKey}
        className="px-3.5 py-3 flex items-start justify-between gap-3"
      >
        <div className="min-w-0 space-y-1 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold font-mono-num tabular-nums">
            <span
              className={
                isActive && note.failStreak === 0 ? 'text-emerald-400' : 'text-amber-400'
              }
            >
              {getStatusLabel(note, pts)}
            </span>
            <span className="text-slate-500">·</span>
            <span className={pointsTextClass}>
              {pts}/10 {pointsUnitLabel}
            </span>
            {typeof note.skillXp === 'number' && (
              <>
                <span className="text-slate-500">·</span>
                <span className="text-emerald-300">XP {note.skillXp}</span>
              </>
            )}
            {typeof note.emaSuccessRate === 'number' && (
              <>
                <span className="text-slate-500">·</span>
                <span className="text-sky-300">EMA {Math.round(note.emaSuccessRate * 100)}%</span>
              </>
            )}
            <span className="text-slate-500">·</span>
            <span className="text-slate-400">
              {note.successCount} {noteStatSuccessWord} · {note.failCount} {noteStatFailWord}
            </span>
          </div>

          <div className="w-full max-w-xs h-1.5 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all ${
                pts >= 8
                  ? 'bg-emerald-400'
                  : pts >= 4
                    ? barMidColorClass
                    : barLowColorClass
              }`}
              style={{ width: `${pts * 10}%` }}
            />
          </div>

          <div className="text-sm font-semibold text-slate-100 leading-snug">
            {note.situationLabel}
          </div>

          <div className="text-xs text-slate-300 leading-snug">
            <span className="text-slate-400">{activeStyleLabel}</span>{' '}
            <span className={`font-semibold ${activeStyleValueClass}`}>
              {styleLabels[note.activeStyle]}
            </span>
            {renderExtraDetails(note)}
          </div>

          {avoidText && (
            <div className="text-[11px] text-slate-400 leading-snug">
              {avoidPrefixText}: {avoidText}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isNoteAppliedByAI(note, noteKind) && (
            <span
              className={`hidden sm:inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-semibold whitespace-nowrap ${applyBadgeClass}`}
            >
              <Sparkles className="w-3 h-3" />
              <span>Tự áp dụng</span>
            </span>
          )}
          <button
            onClick={() => onDelete(note.situationKey)}
            className="p-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-rose-950/70 hover:border-rose-600/60 text-slate-300 hover:text-rose-300 transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center"
            aria-label={`${deleteAriaPrefix} ${note.situationLabel}`}
            title="Xoá tình huống này"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      <section className="space-y-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="font-display text-sm font-bold text-white uppercase tracking-wider">
            {catalogHeading}
          </h3>
          <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
            {catalogSubheading}
          </span>
        </div>

        <div className="border border-slate-800 rounded-lg divide-y divide-slate-800/80 bg-slate-900/40">
          {catalog.map((entry) => {
            const st = styleStats.get(entry.style) ?? { ok: 0, fail: 0 };
            const isRecent = recentStyle === entry.style;

            return (
              <div key={entry.style} className="px-3.5 py-3 space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-2.5 min-w-0">
                    <span className="text-sm font-semibold text-slate-100">{entry.title}</span>
                    {isRecent && (
                      <span className="text-[11px] font-semibold text-emerald-400">Vừa sút</span>
                    )}
                  </div>
                  <span className={`font-mono-num tabular-nums text-[11px] ${tierAccentClass} shrink-0`}>
                    {entry.tierLabel}
                    {st.ok + st.fail > 0
                      ? ` · ${st.ok} ${statSuccessWord} / ${st.fail} ${statFailWord}`
                      : ''}
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-snug">
                  <span className="text-slate-400">Điều kiện:</span> {entry.trigger}
                </p>
                <p className="text-xs text-slate-400 leading-snug">
                  <span className="text-slate-500">{trajectoryLabel}:</span> {entry.trajectory}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-sm font-bold text-white uppercase tracking-wider">
              {notesHeading} ({catalogNotes.length})
            </h3>
            <p className="text-[11px] text-slate-400">{notesDescription}</p>
          </div>
          {catalogNotes.length > 0 && (
            <button
              onClick={onClear}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-rose-950/70 hover:border-rose-600/60 text-xs font-semibold text-slate-200 hover:text-rose-300 transition-colors min-h-[40px] whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Xoá hết</span>
            </button>
          )}
        </div>

        {headerControls}

        {catalogNotes.length === 0 ? (
          <div className="border border-dashed border-slate-800 rounded-lg px-4 py-6 text-center text-xs text-slate-400">
            {emptyText}
          </div>
        ) : notes.length === 0 ? (
          <div className="border border-dashed border-slate-800 rounded-lg px-4 py-6 text-center text-xs text-slate-400">
            {filteredEmptyText ?? emptyText}
          </div>
        ) : groupedSections ? (
          <div className="space-y-2.5">
            {groupedSections.map((group) => {
              const appliedInGroup = group.notes.filter((n) => isNoteAppliedByAI(n, noteKind)).length;
              return (
                <div
                  key={group.key}
                  className="border border-slate-800 rounded-lg bg-slate-900/40 overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={group.onToggle}
                    className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 bg-slate-900/80 hover:bg-slate-800/70 text-left min-h-[42px]"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {group.isOpen ? (
                        <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <span className="text-xs font-bold text-slate-100 uppercase tracking-wide">
                          {group.title}
                        </span>
                        {group.subtitle && (
                          <span className="hidden sm:inline text-[11px] text-slate-400 ml-2">
                            · {group.subtitle}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] font-mono-num tabular-nums shrink-0">
                      {appliedInGroup > 0 && (
                        <span className="text-emerald-400 font-semibold">
                          {appliedInGroup} áp dụng
                        </span>
                      )}
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-200 font-semibold">
                        {group.notes.length}
                      </span>
                    </div>
                  </button>
                  {group.isOpen && (
                    <div className="divide-y divide-slate-800/80 border-t border-slate-800">
                      {group.notes.map(renderNoteRow)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="border border-slate-800 rounded-lg divide-y divide-slate-800/80 bg-slate-900/40">
            {notes.map(renderNoteRow)}
          </div>
        )}
      </section>
    </>
  );
}

interface SliderSectionProps {
  title: string;
  isOpen: boolean;
  onToggle: () => void;
  sectionRef: (el: HTMLElement | null) => void;
  leftColumn: React.ReactNode;
  rightColumn: React.ReactNode;
}

const SliderSection: React.FC<SliderSectionProps> = ({
  title,
  isOpen,
  onToggle,
  sectionRef,
  leftColumn,
  rightColumn,
}) => (
  <section
    ref={sectionRef}
    className="border border-slate-800 rounded-lg bg-slate-900/40 overflow-hidden"
  >
    <button
      type="button"
      onClick={onToggle}
      className="w-full flex items-center justify-between px-4 py-3 bg-slate-900 hover:bg-slate-800/80 text-left min-h-[44px]"
    >
      <span className="font-display text-sm font-bold text-white">{title}</span>
      {isOpen ? (
        <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
      ) : (
        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
      )}
    </button>

    {isOpen && (
      <div className="grid grid-cols-1 md:grid-cols-2 md:divide-x divide-slate-800/70 border-t border-slate-800">
        <div>{leftColumn}</div>
        <div className="border-t md:border-t-0 border-slate-800/80">{rightColumn}</div>
      </div>
    )}
  </section>
);

export const BookGameModal: React.FC<BookGameModalProps> = ({
  isOpen,
  config,
  shotNotesByTeam,
  passNotesByTeam,
  dribbleNotesByTeam,
  gkNotesByTeam,
  lastShot,
  tacticalRecommendations,
  teamTelemetry,
  onChange,
  onApplyRecommendations,
  onDeleteShotNote,
  onClearShotNotes,
  onDeletePassNote,
  onClearPassNotes,
  onDeleteDribbleNote,
  onClearDribbleNotes,
  onDeleteGKNote,
  onClearGKNotes,
  onSave,
  onClose,
}) => {
  const [tab, setTab] = useState<BookTab>('shots');
  const [activeTeam, setActiveTeam] = useState<TeamId>('home');
  const [shotFilter, setShotFilter] = useState<ShotNoteFilter>('ALL');
  const [openShotGroups, setOpenShotGroups] = useState<Record<ShotNoteGroupKey, boolean>>({
    CLOSE: true,
    BOX_EDGE: true,
    LONG_RANGE: true,
    AERIAL: true,
    OTHER: true,
  });
  const [savedNotice, setSavedNotice] = useState(false);
  const [openSections, setOpenSections] = useState<Record<TuningSectionKey, boolean>>({
    outfield: true,
    gk: true,
    referee: false,
    physics: false,
  });

  const sectionRefs = useRef<Record<TuningSectionKey, HTMLElement | null>>({
    outfield: null,
    gk: null,
    referee: null,
    physics: null,
  });

  const shotNotes = shotNotesByTeam[activeTeam];
  const passNotes = passNotesByTeam[activeTeam];
  const dribbleNotes = dribbleNotesByTeam[activeTeam];
  const gkNotes = gkNotesByTeam[activeTeam];

  const sortedNotes = useMemo(
    () =>
      [...shotNotes].sort((a, b) => {
        const ptDiff = (b.points ?? 0) - (a.points ?? 0);
        if (ptDiff !== 0) return ptDiff;
        const winDiff = b.successCount - a.successCount;
        if (winDiff !== 0) return winDiff;
        return b.lastUpdatedAt - a.lastUpdatedAt;
      }),
    [shotNotes]
  );

  const filteredShotNotes = useMemo(
    () => filterShotNotes(sortedNotes, shotFilter),
    [sortedNotes, shotFilter]
  );

  const shotCountsByFilter = useMemo(() => {
    const applied = sortedNotes.filter((n) => isNoteAppliedByAI(n, 'shot')).length;
    return {
      all: sortedNotes.length,
      applied,
      needsWork: sortedNotes.length - applied,
    };
  }, [sortedNotes]);

  const groupedShotSections = useMemo(() => {
    const buckets = new Map<ShotNoteGroupKey, AIShotNote[]>();
    for (const note of filteredShotNotes) {
      const g = getShotNoteGroup(note);
      const list = buckets.get(g);
      if (list) list.push(note);
      else buckets.set(g, [note]);
    }
    return SHOT_NOTE_GROUP_META.filter((m) => (buckets.get(m.key)?.length ?? 0) > 0).map((m) => ({
      key: m.key,
      title: m.title,
      subtitle: m.subtitle,
      notes: buckets.get(m.key)!,
      isOpen: openShotGroups[m.key],
      onToggle: () =>
        setOpenShotGroups((prev) => ({
          ...prev,
          [m.key]: !prev[m.key],
        })),
    }));
  }, [filteredShotNotes, openShotGroups]);

  const sortedPassNotes = useMemo(
    () =>
      [...passNotes].sort((a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt),
    [passNotes]
  );

  const sortedDribbleNotes = useMemo(
    () =>
      [...dribbleNotes].sort((a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt),
    [dribbleNotes]
  );

  const savedTimerRef = useRef<number | null>(null);
  const scrollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    };
  }, []);

  if (!isOpen) return null;

  const recentShotStyle =
    lastShot?.shotStyle && performance.now() - lastShot.timestamp < 8000
      ? lastShot.shotStyle
      : null;

  const handleSave = () => {
    onSave();
    setSavedNotice(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      setSavedNotice(false);
    }, 1600);
  };

  const handleReset = () => {
    onChange(structuredClone(DEFAULT_BOOKGAME_CONFIG));
  };

  const jumpToSection = (key: TuningSectionKey) => {
    setOpenSections((prev) => ({ ...prev, [key]: true }));
    if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null;
      sectionRefs.current[key]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 30);
  };

  const allSectionsOpen = Object.values(openSections).every(Boolean);
  const toggleAllSections = () => {
    const next = !allSectionsOpen;
    setOpenSections({ outfield: next, gk: next, referee: next, physics: next });
  };

  const toggleSection = (key: TuningSectionKey) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-5 bg-slate-950/90"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="w-full max-w-4xl max-h-[92dvh] bg-slate-950 border border-slate-800 rounded-xl shadow-2xl flex flex-col overflow-hidden">
        {/* Clean Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-slate-800 bg-slate-900">
          <div className="flex items-center gap-2.5 min-w-0">
            <BookOpen className="w-5 h-5 text-amber-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="font-display text-base font-bold text-white tracking-wide truncate">
                BookGame
              </h2>
              <p className="text-[11px] text-emerald-300/90 truncate">
                Ghi chú đạt hiệu lực được tự động áp dụng trực tiếp vào AI và lưu trên thiết bị
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            aria-label="Đóng BookGame"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Dedicated Behavior Tabs: Sút / Chuyền / Rê bóng / Thủ môn GK / Điều chỉnh / Luật AI */}
        <div className="flex items-center gap-2 px-4 sm:px-5 py-2.5 bg-slate-900/70 border-b border-slate-800 overflow-x-auto shrink-0">
          {[
            { id: 'shots', label: `Hành vi sút (${shotNotes.length})` },
            { id: 'passes', label: `Hành vi chuyền (${passNotes.length})` },
            { id: 'dribbles', label: `Hành vi rê bóng (${dribbleNotes.length})` },
            { id: 'gk', label: `Thủ môn GK (${gkNotes.length})` },
            { id: 'sliders', label: 'Điều chỉnh' },
            { id: 'docs', label: 'Luật AI' },
          ].map((item) => (
            <button
              key={item.id}
              onClick={() => setTab(item.id as BookTab)}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 transition-colors min-h-[40px] ${
                tab === item.id
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-6">
          {(tab === 'shots' || tab === 'passes' || tab === 'dribbles' || tab === 'gk') && (
            <div className="flex items-center justify-between gap-2 pb-1 border-b border-slate-800/80">
              <span className="text-xs font-semibold text-slate-400">
                {tab === 'gk' ? 'Bộ nhớ thủ môn đội:' : 'Bộ nhớ cầu thủ sân:'}
              </span>
              <div className="flex items-center gap-2">
                {(
                  [
                    { id: 'home', label: 'Đội Xanh (Home)', activeClass: 'bg-sky-500 text-slate-950' },
                    { id: 'away', label: 'Đội Đỏ (Away)', activeClass: 'bg-rose-500 text-slate-950' },
                  ] as const
                ).map((t) => {
                  const count =
                    tab === 'shots'
                      ? shotNotesByTeam[t.id].length
                      : tab === 'passes'
                        ? passNotesByTeam[t.id].length
                        : tab === 'dribbles'
                          ? dribbleNotesByTeam[t.id].length
                          : gkNotesByTeam[t.id].length;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setActiveTeam(t.id)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-colors min-h-[36px] ${
                        activeTeam === t.id
                          ? t.activeClass
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {t.label} ({count})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 1: Built-in 6 Shooting Behaviors + Persistent AI Shot Notes */}
          {tab === 'shots' && (
            <BehaviorNotesTab<ShotStyle, AIShotNote>
              noteKind="shot"
              catalog={SHOT_STYLE_CATALOG}
              catalogHeading="6 Hành vi sút có sẵn trong game"
              catalogSubheading="AI tự chọn theo góc, cự ly & GK"
              trajectoryLabel="Quỹ đạo"
              tierAccentClass="text-amber-400"
              statSuccessWord="bàn"
              statFailWord="hỏng"
              styleLabels={SHOT_STYLE_LABELS}
              notes={filteredShotNotes}
              allNotesForCatalog={sortedNotes}
              groupedSections={groupedShotSections}
              headerControls={
                sortedNotes.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {(
                      [
                        { id: 'ALL', label: `Tất cả (${shotCountsByFilter.all})` },
                        { id: 'APPLIED', label: `Đang áp dụng (${shotCountsByFilter.applied})` },
                        { id: 'NEEDS_WORK', label: `Cần cải thiện (${shotCountsByFilter.needsWork})` },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setShotFilter(f.id)}
                        className={`px-3 py-1.5 rounded-lg border text-xs font-semibold whitespace-nowrap transition-colors min-h-[36px] ${
                          shotFilter === f.id
                            ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                            : 'bg-slate-900 border-slate-700/80 text-slate-300 hover:bg-slate-800'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                ) : null
              }
              notesHeading={`Kinh nghiệm sút ${activeTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`}
              notesDescription="Tình huống được gom gọn đối xứng Trái/Phải (~12–18 thế cốt lõi). Ghi bàn +2đ (tối đa 10đ) tăng độ chuẩn; sút hỏng -1đ và xoay vòng kiểu sút ở mốc 0đ."
              emptyText="Chưa có ghi chú tình huống nào. AI sẽ tự ghi nhớ bàn thắng sạch hoặc các góc sút hỏng và áp dụng trực tiếp vào các trận tiếp theo."
              filteredEmptyText="Không có tình huống nào khớp bộ lọc hiện tại."
              pointsTextClass="text-amber-300"
              pointsUnitLabel="điểm KN"
              noteStatSuccessWord="bàn"
              noteStatFailWord="hỏng"
              barMidColorClass="bg-amber-400"
              barLowColorClass="bg-sky-400"
              activeStyleLabel="Kiểu sút đang chọn:"
              activeStyleValueClass="text-amber-300"
              avoidPrefixText="Đã xoay vòng (vẫn dùng lại khi cần)"
              applyBadgeClass="bg-emerald-950/60 border-emerald-700/40 text-emerald-300"
              deleteAriaPrefix="Xoá ghi chú"
              recentStyle={recentShotStyle}
              getStatusLabel={(note, pts) => {
                const isActive = note.status === 'ACTIVE';
                if (pts >= 10) return 'Thuần thục tối đa (Ưu tiên cao nhất)';
                if (pts >= 4 && note.failStreak === 0) return 'Điểm cao · Ưu tiên tình huống';
                if (pts > 0 && note.failStreak === 0) return 'Đang tích lũy · Tăng độ chuẩn';
                if (note.failStreak > 0 && pts > 0) return 'Bị phạt (-1đ) · Giảm ưu tiên';
                if (pts === 0 && isActive) return '0đ · Sắp xoay vòng nếu hỏng tiếp';
                return '0đ · Xoay vòng thử kiểu khác';
              }}
              renderExtraDetails={(note) => {
                const hasPower = typeof note.powerBias === 'number' && Math.abs(note.powerBias) >= 0.008;
                const hasAngle = typeof note.angleSafetyBias === 'number' && Math.abs(note.angleSafetyBias) >= 0.008;
                return (
                  <>
                    {(hasPower || hasAngle) && (
                      <span className="ml-2 text-[11px] font-mono-num text-amber-300/90">
                        ({hasPower ? `Lực ${note.powerBias! >= 0 ? '+' : ''}${Math.round(note.powerBias! * 100)}%` : ''}
                        {hasPower && hasAngle ? ' · ' : ''}
                        {hasAngle ? `An toàn góc ${note.angleSafetyBias! >= 0 ? '+' : ''}${Math.round(note.angleSafetyBias! * 100)}%` : ''})
                      </span>
                    )}
                    {note.howScored && (
                      <div className="text-xs text-slate-300 leading-snug mt-1">
                        <span className="text-slate-400">Ghi nhận:</span> {note.howScored}
                      </div>
                    )}
                  </>
                );
              }}
              onClear={() => onClearShotNotes(activeTeam)}
              onDelete={(key) => onDeleteShotNote(activeTeam, key)}
            />
          )}

          {/* TAB 2: Passing Behaviors + Smart AI Pass Notes (+2đ / -1đ) */}
          {tab === 'passes' && (
            <BehaviorNotesTab<PassStyle, AIPassNote>
              noteKind="pass"
              catalog={PASS_STYLE_CATALOG}
              catalogHeading="7 Hành vi chuyền bóng có sẵn trong game"
              catalogSubheading="GK ném tay tối đa nửa sân · Phát chân vượt tuyến"
              trajectoryLabel="Quỹ đạo"
              tierAccentClass="text-sky-400"
              statSuccessWord="chuẩn"
              statFailWord="mất"
              styleLabels={PASS_STYLE_LABELS}
              notes={sortedPassNotes}
              notesHeading={`Ghi chú chuyền bóng ${activeTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`}
              notesDescription="Chuyền chuẩn lực dính chân đồng đội +2đ (tối đa 10đ); chuyền quá nhẹ không tới, quá mạnh ra ngoài hoặc lỗi đường chuyền bị phạt -1đ và tự hiệu chỉnh lực chuyền (duy trì hệ số chuẩn hóa cả khi 10/10đ; 0đ bị phạt tiếp mới xoay vòng đổi phương án)."
              emptyText="Chưa có ghi chú chuyền bóng. Khi AI chuyền thành công dính chân đồng đội (+2đ) hoặc chuyền hỏng bị bắt bài, điểm KN sẽ tự lưu trên máy và áp dụng ngay cho AI."
              pointsTextClass="text-sky-400"
              pointsUnitLabel="điểm"
              noteStatSuccessWord="dính chân"
              noteStatFailWord="mất bóng"
              barMidColorClass="bg-sky-400"
              barLowColorClass="bg-amber-400"
              activeStyleLabel="Phương án & Lực:"
              activeStyleValueClass="text-white"
              avoidPrefixText="Đã xoay vòng (vẫn tận dụng khi cần)"
              applyBadgeClass="bg-sky-950/60 border-sky-700/40 text-sky-300"
              deleteAriaPrefix="Xoá ghi chú chuyền"
              getStatusLabel={(note, pts) => {
                const isActive = note.status === 'ACTIVE';
                if (pts >= 10) return 'Thuần thục tối đa (Ưu tiên cao nhất)';
                if (pts >= 4 && note.failStreak === 0) return 'Điểm cao · Ưu tiên tình huống';
                if (pts > 0 && note.failStreak === 0) return 'Đang tích lũy · Có hiệu lực';
                if (note.failStreak > 0 && pts > 0) return 'Bị phạt (-1đ) · Tự chỉnh lực';
                if (isActive) return 'Đang rèn lại phương án';
                return '0đ · Xoay vòng thử bài khác';
              }}
              renderExtraDetails={(note) => (
                <>
                  {typeof note.speedAdjustMult === 'number' &&
                    Math.abs(note.speedAdjustMult - 1) >= 0.02 && (
                      <span className="ml-2 text-[11px] font-mono-num text-sky-300">
                        (Hiệu chỉnh lực {Math.round(note.speedAdjustMult * 100)}%)
                      </span>
                    )}
                  {typeof note.powerBias === 'number' && Math.abs(note.powerBias) >= 0.008 && (
                    <span className="ml-2 text-[11px] font-mono-num text-emerald-300">
                      (Lực vi chỉnh {note.powerBias >= 0 ? '+' : ''}{Math.round(note.powerBias * 100)}%)
                    </span>
                  )}
                  {typeof note.leadBias === 'number' && Math.abs(note.leadBias) >= 0.02 && (
                    <span className="ml-2 text-[11px] font-mono-num text-amber-300">
                      (Đón đà {note.leadBias >= 0 ? '+' : ''}{note.leadBias.toFixed(2)}m)
                    </span>
                  )}
                  {note.lastReason && (
                    <div className="text-xs text-slate-300 leading-snug mt-1">
                      <span className="text-slate-400">Lý do:</span> {note.lastReason}
                    </div>
                  )}
                  {note.lessonNote && (
                    <div className="text-xs text-emerald-300/90 leading-snug mt-1">
                      {note.lessonNote}
                    </div>
                  )}
                </>
              )}
              onClear={() => onClearPassNotes(activeTeam)}
              onDelete={(key) => onDeletePassNote(activeTeam, key)}
            />
          )}

          {/* TAB 3: Dribbling Behaviors + Seam-Finding AI Dribble Notes (+2đ / -1đ) */}
          {tab === 'dribbles' && (
            <BehaviorNotesTab<DribbleStyle, AIDribbleNote>
              noteKind="dribble"
              catalog={DRIBBLE_STYLE_CATALOG}
              catalogHeading="5 Hành vi rê bóng có sẵn trong game"
              catalogSubheading="Rê bóng dưới chân toàn sân · Quét 360° tìm khe sơ hở"
              trajectoryLabel="Cách xử lý"
              tierAccentClass="text-emerald-400"
              statSuccessWord="mở khe"
              statFailWord="mất"
              styleLabels={DRIBBLE_STYLE_LABELS}
              notes={sortedDribbleNotes}
              notesHeading={`Ghi chú rê bóng ${activeTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'}`}
              notesDescription="Rê giữ bóng mở được khe sơ hở hoặc góc sút +2đ (tối đa 10đ, tăng dần ảnh hưởng từ 1–10đ); mất bóng/bí khe bị phạt -1đ giảm ưu tiên; khi 0đ mà còn mất sẽ xoay vòng đổi bài rê (không bỏ vĩnh viễn mà vẫn dùng lại khi phù hợp)."
              emptyText="Chưa có ghi chú rê bóng. Khi AI rê bóng thoát vây tìm khe chuyền sơ hở (+2đ) hoặc mất bóng trong tình huống khó (-1đ), điểm KN sẽ tự lưu trên máy và áp dụng ngay cho AI."
              pointsTextClass="text-emerald-400"
              pointsUnitLabel="điểm"
              noteStatSuccessWord="mở khe"
              noteStatFailWord="mất bóng"
              barMidColorClass="bg-sky-400"
              barLowColorClass="bg-amber-400"
              activeStyleLabel="Hướng rê ưu tiên:"
              activeStyleValueClass="text-white"
              avoidPrefixText="Đã xoay vòng (vẫn dùng lại khi hợp thế)"
              applyBadgeClass="bg-emerald-950/60 border-emerald-700/40 text-emerald-300"
              deleteAriaPrefix="Xoá ghi chú rê bóng"
              getStatusLabel={(note, pts) => {
                if (pts >= 10) return 'Mở khe thuần thục (Ưu tiên cao nhất)';
                if (pts >= 4 && note.failStreak === 0) return 'Điểm cao · Ưu tiên tình huống';
                if (pts > 0 && note.failStreak === 0) return 'Đang tích lũy · Có hiệu lực';
                if (note.failStreak > 0 && pts > 0) return 'Bị trừ (-1đ) · Giảm ưu tiên';
                if (note.status === 'ACTIVE') return 'Đang rèn lại bài rê';
                return '0đ · Xoay vòng sửa bài rê';
              }}
              renderExtraDetails={(note) => (
                <>
                  {note.lastReason && (
                    <div className="text-xs text-slate-300 leading-snug mt-1">
                      <span className="text-slate-400">Diễn biến:</span> {note.lastReason}
                    </div>
                  )}
                  {note.lessonNote && (
                    <div className="text-xs text-emerald-300/90 leading-snug mt-1">
                      {note.lessonNote}
                    </div>
                  )}
                </>
              )}
              onClear={() => onClearDribbleNotes(activeTeam)}
              onDelete={(key) => onDeleteDribbleNote(activeTeam, key)}
            />
          )}

          {/* TAB 3B: Dedicated Goalkeeper Skill XP Notes (Isolated from Outfield Notes) */}
          {tab === 'gk' && (
            <>
              <section className="space-y-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="font-display text-sm font-bold text-white uppercase tracking-wider">
                    6 Kỹ năng chuyên biệt của Thủ môn GK
                  </h3>
                  <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                    Lưu tách biệt hoàn toàn với 8 cầu thủ sân
                  </span>
                </div>
                <div className="border border-slate-800 rounded-lg divide-y divide-slate-800/80 bg-slate-900/40">
                  {GK_SKILL_CATALOG.map((entry) => {
                    const matched = gkNotes.find((n) => n.situationKey === entry.category);
                    return (
                      <div key={entry.category} className="px-3.5 py-3 space-y-1">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="text-sm font-semibold text-slate-100">{entry.title}</span>
                          {matched && (
                            <span className="font-mono-num tabular-nums text-[11px] text-emerald-400 shrink-0">
                              XP {matched.skillXp} · EMA {Math.round(matched.emaSuccessRate * 100)}%
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-400 leading-snug">{entry.role}</p>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h3 className="font-display text-sm font-bold text-white uppercase tracking-wider">
                      Kinh nghiệm Thủ môn {activeTeam === 'home' ? 'Đội Xanh' : 'Đội Đỏ'} ({gkNotes.length})
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      GK tự học đọc đường cong xoáy, thời điểm lao 1v1, vùng hiểm góc cao và chọn cự ly phát bóng an toàn.
                    </p>
                  </div>
                  {gkNotes.length > 0 && (
                    <button
                      onClick={() => onClearGKNotes(activeTeam)}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-rose-950/70 hover:border-rose-600/60 text-xs font-semibold text-slate-200 hover:text-rose-300 transition-colors min-h-[40px] whitespace-nowrap shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Xoá hết</span>
                    </button>
                  )}
                </div>

                {gkNotes.length === 0 ? (
                  <div className="border border-dashed border-slate-800 rounded-lg px-4 py-6 text-center text-xs text-slate-400">
                    Chưa có ghi chú thủ môn cho đội này. Qua các pha cản phá, đối mặt 1v1 hoặc phát bóng, GK sẽ tự tích lũy Skill XP và tự tinh chỉnh phản xạ.
                  </div>
                ) : (
                  <div className="border border-slate-800 rounded-lg divide-y divide-slate-800/80 bg-slate-900/40">
                    {gkNotes.map((note) => (
                      <div key={note.situationKey} className="px-3.5 py-3 flex items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold font-mono-num tabular-nums">
                            <span className={note.status === 'ACTIVE' && note.failStreak === 0 ? 'text-emerald-400' : 'text-amber-400'}>
                              {note.points >= 8 ? 'Phản xạ thuần thục' : note.points >= 3 ? 'Đang tiến bộ' : 'Đang tự hiệu chỉnh'}
                            </span>
                            <span className="text-slate-500">·</span>
                            <span className="text-amber-300">{note.points}/10 điểm</span>
                            <span className="text-slate-500">·</span>
                            <span className="text-emerald-300">XP {note.skillXp}</span>
                            <span className="text-slate-500">·</span>
                            <span className="text-sky-300">EMA {Math.round(note.emaSuccessRate * 100)}%</span>
                            <span className="text-slate-500">·</span>
                            <span className="text-slate-400">
                              {note.successCount} chuẩn · {note.failCount} lọt
                            </span>
                          </div>
                          <div className="text-sm font-semibold text-slate-100 leading-snug">
                            {note.situationLabel}
                          </div>
                          <div className="text-[11px] font-mono-num text-slate-300">
                            Đọc xoáy {Math.round(note.curveReadGain * 100)}% · Lao 1v1 {note.rushAggressionBias >= 0 ? '+' : ''}{note.rushAggressionBias.toFixed(2)}m · Lực phát {note.distPowerBias >= 0 ? '+' : ''}{Math.round(note.distPowerBias * 100)}%
                          </div>
                          {note.lastReason && (
                            <div className="text-xs text-slate-300 leading-snug">
                              <span className="text-slate-400">Ghi nhận:</span> {note.lastReason}
                            </div>
                          )}
                          {note.lessonNote && (
                            <div className="text-xs text-emerald-300/90 leading-snug">{note.lessonNote}</div>
                          )}
                        </div>
                        <button
                          onClick={() => onDeleteGKNote(activeTeam, note.situationKey)}
                          className="p-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-rose-950/70 hover:border-rose-600/60 text-slate-300 hover:text-rose-300 transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
                          aria-label={`Xoá ghi chú GK ${note.situationLabel}`}
                          title="Xoá kỹ năng GK này"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {/* TAB 4: Unified Clean Scrollable Sliders (Collapsible Sections + Jump Bar) */}
          {tab === 'sliders' && (
            <div className="space-y-4">
              {tacticalRecommendations && tacticalRecommendations.length > 0 && (
                <section className="rounded-lg border border-slate-800 bg-slate-900/60 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
                    <div>
                      <h3 className="text-xs font-bold text-slate-100">
                        Gợi ý điều chỉnh tự động từ dữ liệu trận
                      </h3>
                      {teamTelemetry && (
                        <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                          Xanh: Chuyền {teamTelemetry.home.passAccuracyPct}% · Mất giữa {teamTelemetry.home.midfieldTurnovers} · Thể lực {teamTelemetry.home.avgStaminaPct}%
                          {' · '}
                          Đỏ: Chuyền {teamTelemetry.away.passAccuracyPct}% · Mất giữa {teamTelemetry.away.midfieldTurnovers} · Thể lực {teamTelemetry.away.avgStaminaPct}%
                        </p>
                      )}
                    </div>
                    {onApplyRecommendations && (
                      <button
                        type="button"
                        onClick={() => onApplyRecommendations(tacticalRecommendations)}
                        className="px-3 py-1.5 rounded-md bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs whitespace-nowrap shrink-0 min-h-[36px]"
                      >
                        Áp dụng tất cả
                      </button>
                    )}
                  </div>
                  <div className="divide-y divide-slate-800/80">
                    {tacticalRecommendations.map((rec) => {
                      const field = rec.targetKey.replace('outfieldAI.', '') as keyof BookGameConfig['outfieldAI'];
                      const liveVal = Number(config.outfieldAI[field]);
                      const alreadyMatched = Math.abs(liveVal - rec.suggestedValue) < 0.015;
                      return (
                        <div key={rec.id} className="py-2.5 flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-100 leading-snug">{rec.title}</div>
                            <p className="text-[11px] text-slate-400 leading-snug mt-0.5">{rec.reason}</p>
                            <div className="text-[11px] font-mono-num tabular-nums text-amber-300 mt-0.5">
                              {rec.targetLabel}: {rec.currentValue}
                              {rec.unit ?? ''} → {rec.suggestedValue}
                              {rec.unit ?? ''}
                            </div>
                          </div>
                          {onApplyRecommendations && (
                            <button
                              type="button"
                              disabled={alreadyMatched}
                              onClick={() => onApplyRecommendations([rec])}
                              className={`px-3 py-1.5 rounded-md text-xs font-bold whitespace-nowrap shrink-0 min-h-[38px] flex items-center gap-1 ${
                                alreadyMatched
                                  ? 'bg-slate-800 text-emerald-400 cursor-default'
                                  : 'bg-sky-500 hover:bg-sky-400 text-slate-950'
                              }`}
                            >
                              {alreadyMatched && <Check className="w-3.5 h-3.5" />}
                              <span>{alreadyMatched ? 'Đã khớp' : 'Áp dụng'}</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { key: 'outfield', label: 'Cầu thủ (14)' },
                      { key: 'gk', label: 'Thủ môn (7)' },
                      { key: 'referee', label: 'Trọng tài (5)' },
                      { key: 'physics', label: 'Vật lý (7)' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.key}
                      onClick={() => jumpToSection(item.key)}
                      className="px-2.5 py-1.5 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs font-semibold text-slate-300 whitespace-nowrap min-h-[36px]"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <button
                  onClick={toggleAllSections}
                  className="px-2.5 py-1.5 rounded-md text-xs font-semibold text-amber-400 hover:text-amber-300 whitespace-nowrap min-h-[36px]"
                >
                  {allSectionsOpen ? 'Thu gọn hết' : 'Mở tất cả'}
                </button>
              </div>

              <SliderSection
                title="1. Cầu thủ 1-1-2 (14 thanh kéo)"
                isOpen={openSections.outfield}
                onToggle={() => toggleSection('outfield')}
                sectionRef={(el) => {
                  sectionRefs.current.outfield = el;
                }}
                leftColumn={
                  <>
                    <SliderRow
                      label="Số người áp sát bóng"
                      hint="Giới hạn cầu thủ mỗi đội cùng lao vào bóng."
                      value={config.outfieldAI.maxActivePressers}
                      min={1}
                      max={2}
                      step={1}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, maxActivePressers: v } })
                      }
                    />
                    <SliderRow
                      label="Ưu tiên khe chuyền an toàn"
                      hint="Trọng số né đối thủ khi chọn đường chuyền."
                      value={config.outfieldAI.passLaneSafetyWeight}
                      min={0.2}
                      max={1.0}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, passLaneSafetyWeight: v } })
                      }
                    />
                    <SliderRow
                      label="Xu hướng chọc khe"
                      hint="Độ nhạy tung chọc khe sệt & bổng cho FW."
                      value={config.outfieldAI.throughBallTrigger}
                      min={0.1}
                      max={1.0}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, throughBallTrigger: v } })
                      }
                    />
                    <SliderRow
                      label="Ngưỡng khoảng trống sút"
                      hint="Thấp = sút táo bạo; Cao = chờ góc thoáng."
                      value={config.outfieldAI.shotThreshold}
                      min={0.15}
                      max={0.85}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, shotThreshold: v } })
                      }
                    />
                    <SliderRow
                      label="Ưu tiên căn ngang cột xa"
                      hint="Mức chênh xG để FW chuyền ngang thay vì tự sút."
                      value={config.outfieldAI.squareCrossBonus}
                      min={0.05}
                      max={0.5}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, squareCrossBonus: v } })
                      }
                    />
                    <SliderRow
                      label="Khoảng trống tiếp tục rê bóng"
                      hint="Không có địch trong bán kính này sẽ tiếp tục rê."
                      value={config.outfieldAI.dribbleUnmarkedDist}
                      min={2.0}
                      max={7.0}
                      step={0.5}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, dribbleUnmarkedDist: v } })
                      }
                    />
                    <SliderRow
                      label="Tỷ lệ xỏ háng (Nutmeg)"
                      hint="Xác suất xỏ háng khi hậu vệ lao vào áp sát."
                      value={config.outfieldAI.nutmegAttemptRate}
                      min={0}
                      max={0.65}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, nutmegAttemptRate: v } })
                      }
                    />
                  </>
                }
                rightColumn={
                  <>
                    <SliderRow
                      label="Tầm xoạc liều của CB"
                      hint="Cự ly CB tung cú xoạc khi hàng thủ bị vượt 1v1."
                      value={config.outfieldAI.cbLastManSlideDist}
                      min={1.5}
                      max={4.5}
                      step={0.25}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, cbLastManSlideDist: v } })
                      }
                    />
                    <SliderRow
                      label="Độ sâu FW lùi thủ phụ CB"
                      hint="Bóng lùi sâu dưới ngưỡng này sẽ kéo 1 FW về hỗ trợ."
                      value={config.outfieldAI.fwHelpDefenseTrigger}
                      min={0.1}
                      max={0.9}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, fwHelpDefenseTrigger: v } })
                      }
                    />
                    <SliderRow
                      label="Độ giãn chạy chỗ kép (FW)"
                      hint="Khoảng cách tách ngang giữa 2 tiền đạo."
                      value={config.outfieldAI.fwDualRunSpread}
                      min={2.5}
                      max={8.5}
                      step={0.5}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, fwDualRunSpread: v } })
                      }
                    />
                    <SliderRow
                      label="Tầm nhìn thực tế AI (FOV)"
                      hint="Góc quan sát phía trước để quét đồng đội & kèm người."
                      value={config.outfieldAI.visionFovDeg}
                      min={90}
                      max={180}
                      step={5}
                      unit="°"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, visionFovDeg: v } })
                      }
                    />
                    <SliderRow
                      label="Thời gian giữ chỗ không bóng"
                      hint="Nhịp giữ vị trí trống chờ chuyền, tránh chạy nhấp nhô."
                      value={config.outfieldAI.offballCommitSec}
                      min={0.3}
                      max={2.0}
                      step={0.05}
                      unit="s"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, offballCommitSec: v } })
                      }
                    />
                    <SliderRow
                      label="Hồi chiêu chống spam đánh đầu"
                      hint="Thời gian nghỉ tối thiểu giữa 2 pha đánh đầu."
                      value={config.outfieldAI.headerCooldownSec}
                      min={0.5}
                      max={3.0}
                      step={0.1}
                      unit="s"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, headerCooldownSec: v } })
                      }
                    />
                    <SliderRow
                      label="Cự ly rê tiến gần gôn trước khi sút"
                      hint="Thoáng phía trước & xa hơn mức này sẽ rê tiến sát vòng cấm dễ sút hơn sút xa (0m = Tắt)."
                      value={config.outfieldAI.dribbleToCloseShotDist}
                      min={0}
                      max={15.0}
                      step={0.5}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, outfieldAI: { ...config.outfieldAI, dribbleToCloseShotDist: v } })
                      }
                    />
                  </>
                }
              />

              <SliderSection
                title="2. Thủ môn GK (7 thanh kéo)"
                isOpen={openSections.gk}
                onToggle={() => toggleSection('gk')}
                sectionRef={(el) => {
                  sectionRefs.current.gk = el;
                }}
                leftColumn={
                  <>
                    <SliderRow
                      label="Cự ly GK lao lên 1v1"
                      hint="Tiền đạo lọt qua CB trong tầm này GK sẽ dâng khép góc."
                      value={config.gkAI.rush1v1TriggerDist}
                      min={5.0}
                      max={13.0}
                      step={0.5}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, rush1v1TriggerDist: v } })
                      }
                    />
                    <SliderRow
                      label="Mức độ khép góc phân giác"
                      hint="Độ bám theo trục phân giác bóng - tâm khung thành."
                      value={config.gkAI.angleNarrowStrength}
                      min={0.3}
                      max={1.0}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, angleNarrowStrength: v } })
                      }
                    />
                    <SliderRow
                      label="Độ lệch mở góc bẫy bắt bài"
                      hint="Hơi mở 1 góc để dụ tiền đạo sút rồi đổ người."
                      value={config.gkAI.baitOpenBias}
                      min={0}
                      max={0.4}
                      step={0.02}
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, baitOpenBias: v } })
                      }
                    />
                    <SliderRow
                      label="Ngưỡng tốc độ bóng nảy ra"
                      hint="Bóng nhanh hơn mức này sẽ đẩy nảy ra thay vì bắt dính."
                      value={config.gkAI.parryPowerThreshold}
                      min={12}
                      max={24}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, parryPowerThreshold: v } })
                      }
                    />
                  </>
                }
                rightColumn={
                  <>
                    <SliderRow
                      label="Cự ly an toàn khi GK chuyền"
                      hint="GK né ném vào đồng đội bị áp sát dưới mức này."
                      value={config.gkAI.safePassMinDist}
                      min={2.5}
                      max={8.0}
                      step={0.5}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, safePassMinDist: v } })
                      }
                    />
                    <SliderRow
                      label="Giới hạn tầm với tay GK"
                      hint="Phạm vi sải tay thực tế — bóng quá tầm sẽ thành bàn."
                      value={config.gkAI.handReachMeters}
                      min={0.55}
                      max={1.05}
                      step={0.03}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, handReachMeters: v } })
                      }
                    />
                    <SliderRow
                      label="GK chỉ huy CB che lưới"
                      hint="0 = Tắt, 1 = GK chỉ đạo CB bọc khung thành khi bị trớ."
                      value={config.gkAI.allowCbCommand ? 1 : 0}
                      min={0}
                      max={1}
                      step={1}
                      formatValue={(v) => (v >= 0.5 ? 'BẬT' : 'TẮT')}
                      onChange={(v) =>
                        onChange({ ...config, gkAI: { ...config.gkAI, allowCbCommand: v >= 0.5 } })
                      }
                    />
                  </>
                }
              />

              <SliderSection
                title="3. Trọng tài & Phạt (5 thanh kéo)"
                isOpen={openSections.referee}
                onToggle={() => toggleSection('referee')}
                sectionRef={(el) => {
                  sectionRefs.current.referee = el;
                }}
                leftColumn={
                  <>
                    <SliderRow
                      label="Độ nghiêm khắc thổi phạt"
                      hint="Mức độ bắt lỗi khi xoạc trúng người."
                      value={config.referee.foulStrictness}
                      min={0.2}
                      max={1.0}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, referee: { ...config.referee, foulStrictness: v } })
                      }
                    />
                    <SliderRow
                      label="Vòng khóa Fair-Play khi phạt"
                      hint="Cự ly tối thiểu đối thủ phải lùi khi đá phạt/biên."
                      value={config.referee.fairPlayRadius}
                      min={2.5}
                      max={6.0}
                      step={0.25}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, referee: { ...config.referee, fairPlayRadius: v } })
                      }
                    />
                    <SliderRow
                      label="Cự ly hàng rào sút phạt"
                      hint="Khoảng cách hàng rào chắn trước điểm đá phạt."
                      value={config.referee.wallDistance}
                      min={4.0}
                      max={7.5}
                      step={0.25}
                      unit="m"
                      onChange={(v) =>
                        onChange({ ...config, referee: { ...config.referee, wallDistance: v } })
                      }
                    />
                  </>
                }
                rightColumn={
                  <>
                    <SliderRow
                      label="Số cầu thủ dựng hàng rào"
                      hint="Số người tham gia hàng rào (trừ Penalty)."
                      value={config.referee.wallSize}
                      min={1}
                      max={3}
                      step={1}
                      onChange={(v) =>
                        onChange({ ...config, referee: { ...config.referee, wallSize: v } })
                      }
                    />
                    <SliderRow
                      label="Thời lượng trận đấu (2 hiệp)"
                      hint={`Mỗi hiệp ${Math.round((config.referee.matchDurationSec / 120) * 10) / 10} phút thực tế (mặc định 360s = 6 phút).`}
                      value={config.referee.matchDurationSec}
                      min={120}
                      max={1200}
                      step={60}
                      unit="s"
                      onChange={(v) =>
                        onChange({ ...config, referee: { ...config.referee, matchDurationSec: v } })
                      }
                    />
                  </>
                }
              />

              <SliderSection
                title="4. Vật lý, Lực sút & Lực chuyền (10 thanh kéo)"
                isOpen={openSections.physics}
                onToggle={() => toggleSection('physics')}
                sectionRef={(el) => {
                  sectionRefs.current.physics = el;
                }}
                leftColumn={
                  <>
                    <SliderRow
                      label="Trọng lực bóng (Gravity)"
                      hint="Ảnh hưởng độ rơi của bóng bổng và đánh đầu."
                      value={config.physics.gravity}
                      min={15}
                      max={30}
                      step={0.5}
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, gravity: v } })
                      }
                    />
                    <SliderRow
                      label="Độ nảy mặt sân"
                      hint="Hệ số nảy khi bóng chạm cỏ hoặc cột/xà."
                      value={config.physics.ballRestitution}
                      min={0.45}
                      max={0.85}
                      step={0.02}
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, ballRestitution: v } })
                      }
                    />
                    <SliderRow
                      label="Trọng số tư thế sút"
                      hint="Lệch hướng người khi sút sẽ giảm lực theo hệ số này."
                      value={config.physics.postureAlignmentWeight}
                      min={0.3}
                      max={1.0}
                      step={0.05}
                      onChange={(v) =>
                        onChange({
                          ...config,
                          physics: { ...config.physics, postureAlignmentWeight: v },
                        })
                      }
                    />
                    <SliderRow
                      label="Hệ số chân nghịch"
                      hint="Tỷ lệ lực giữ lại khi dùng chân không thuận."
                      value={config.physics.weakFootFactor}
                      min={0.6}
                      max={0.95}
                      step={0.05}
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, weakFootFactor: v } })
                      }
                    />
                    <SliderRow
                      label="Lực chuyền Nhẹ"
                      hint="Banh đi nhẹ, độ chính xác cao nhất cho cự ly ngắn."
                      value={config.physics.lightPassSpeed}
                      min={5.0}
                      max={11.0}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, lightPassSpeed: v } })
                      }
                    />
                  </>
                }
                rightColumn={
                  <>
                    <SliderRow
                      label="Lực sút Nhẹ"
                      hint="Banh đi nhẹ, đặt lòng chuẩn xác nhất."
                      value={config.physics.lightShotSpeed}
                      min={10}
                      max={17}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, lightShotSpeed: v } })
                      }
                    />
                    <SliderRow
                      label="Lực sút Trung Bình"
                      hint="Tốc độ TB, cứa lòng/sệt độ chính xác cao."
                      value={config.physics.mediumShotSpeed}
                      min={16}
                      max={23}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, mediumShotSpeed: v } })
                      }
                    />
                    <SliderRow
                      label="Lực sút Cao"
                      hint="Banh bay nhanh mạnh nhất nhưng độ chính xác thấp (dễ lệch/vọt xà)."
                      value={config.physics.highShotSpeed}
                      min={22}
                      max={30}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, highShotSpeed: v } })
                      }
                    />
                    <SliderRow
                      label="Lực chuyền Trung Bình"
                      hint="Chuyền vừa lực, độ chính xác cao cho tuyến giữa."
                      value={config.physics.mediumPassSpeed}
                      min={10.0}
                      max={17.5}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, mediumPassSpeed: v } })
                      }
                    />
                    <SliderRow
                      label="Lực chuyền Cao"
                      hint="Phất dài / căng ngang nhanh mạnh nhưng độ chính xác thấp."
                      value={config.physics.highPassSpeed}
                      min={15.0}
                      max={24.5}
                      step={0.5}
                      unit=" m/s"
                      onChange={(v) =>
                        onChange({ ...config, physics: { ...config.physics, highPassSpeed: v } })
                      }
                    />
                  </>
                }
              />
            </div>
          )}

          {/* TAB 5: Clean Hairline-Divided Rulebook */}
          {tab === 'docs' && (
            <div className="space-y-6">
              {BOOKGAME_DOCUMENTATION.map((sec) => (
                <section key={sec.id} className="space-y-2.5">
                  <div className="border-b border-slate-800 pb-2">
                    <h3 className="font-display text-sm font-bold text-amber-400 uppercase tracking-wider">
                      {sec.title}
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">{sec.subtitle}</p>
                  </div>
                  <div className="border border-slate-800 rounded-lg divide-y divide-slate-800/80 bg-slate-900/40">
                    {sec.rules.map((r) => (
                      <div key={r.code} className="px-3.5 py-3 space-y-1">
                        <div className="flex items-baseline gap-2 text-xs">
                          <span className="font-mono-num text-sky-400 font-bold shrink-0">
                            {r.code}
                          </span>
                          <span className="text-slate-100 text-sm font-semibold">{r.title}</span>
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed">{r.detail}</p>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-t border-slate-800 bg-slate-900 shrink-0">
          <button
            onClick={handleReset}
            className="flex items-center gap-2 px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors min-h-[40px] whitespace-nowrap"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Mặc định</span>
          </button>

          <div className="flex items-center gap-3">
            {savedNotice && (
              <span className="text-xs font-semibold text-emerald-400 whitespace-nowrap">
                Đã lưu BookGame
              </span>
            )}
            <button
              onClick={handleSave}
              className="flex items-center gap-2 px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold transition-colors min-h-[40px] whitespace-nowrap"
            >
              <Save className="w-4 h-4" />
              <span>Lưu Config</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
