import {
  AIDribbleNote,
  AIPassNote,
  AIShotNote,
  BookGameConfig,
  BookGameSectionDoc,
  CameraPreset,
  DribbleStyle,
  DribbleStyleCatalogEntry,
  GKSkillCategory,
  GKSkillNote,
  LiveMatchSnapshot,
  PassStyle,
  PassStyleCatalogEntry,
  ShotStyle,
  ShotStyleCatalogEntry,
  StyleOutcomeStat,
  TacticalRecommendation,
  TacticalSliderTarget,
  TeamId,
  TeamTacticalSummary,
  TeamTacticalTelemetry,
} from '../types/game';

export const BOOKGAME_STORAGE_KEY = 'football_5v5_bookgame_v1';
export const SHOT_NOTES_STORAGE_KEY = 'football_5v5_shot_notes_v1';
export const PASS_NOTES_STORAGE_KEY = 'football_5v5_pass_notes_v1';
export const DRIBBLE_NOTES_STORAGE_KEY = 'football_5v5_dribble_notes_v1';
export const SHOT_NOTES_TEAM_STORAGE_KEYS: Record<TeamId, string> = {
  home: 'football_5v5_shot_notes_home_v2',
  away: 'football_5v5_shot_notes_away_v2',
};
export const PASS_NOTES_TEAM_STORAGE_KEYS: Record<TeamId, string> = {
  home: 'football_5v5_pass_notes_home_v2',
  away: 'football_5v5_pass_notes_away_v2',
};
export const DRIBBLE_NOTES_TEAM_STORAGE_KEYS: Record<TeamId, string> = {
  home: 'football_5v5_dribble_notes_home_v2',
  away: 'football_5v5_dribble_notes_away_v2',
};
export const GK_NOTES_TEAM_STORAGE_KEYS: Record<TeamId, string> = {
  home: 'football_5v5_gk_notes_home_v1',
  away: 'football_5v5_gk_notes_away_v1',
};
export const GK_SKILL_LABELS: Record<GKSkillCategory, string> = {
  SAVE_NEAR_LOW: 'Bắt & đẩy bóng sệt góc gần',
  SAVE_FAR_CURVE: 'Đọc cú sút xoáy & góc xa',
  SAVE_HIGH_TOP_A: 'Cản phá bóng bổng góc chữ A',
  CLOSE_1V1: 'Băng ra khép góc đối mặt 1v1',
  DISTRIBUTE_SHORT: 'Phát/ném bóng ngắn an toàn',
  DISTRIBUTE_LONG: 'Phát bóng dài phản công',
};
export const GK_SKILL_CATALOG: { category: GKSkillCategory; title: string; role: string }[] = [
  { category: 'SAVE_NEAR_LOW', title: '1. Phản xạ tầm thấp góc gần', role: 'Đọc sút sệt căng & đẩy bóng ra biên an toàn' },
  { category: 'SAVE_FAR_CURVE', title: '2. Đọc quỹ đạo xoáy góc xa', role: 'Tự tăng độ nhạy đọc spin cứa lòng qua từng pha' },
  { category: 'SAVE_HIGH_TOP_A', title: '3. Cản phá bổng góc chữ A', role: 'Đoán trước đỉnh bóng bổng & đẩy vọt qua xà' },
  { category: 'CLOSE_1V1', title: '4. Đối mặt băng ra 1v1', role: 'Tối ưu cự ly lao ra khép góc tiền đạo thoát xuống' },
  { category: 'DISTRIBUTE_SHORT', title: '5. Phát bóng ngắn triển khai', role: 'Ném sệt/bổng tầm gần giúp đội nhà giữ bóng chắc' },
  { category: 'DISTRIBUTE_LONG', title: '6. Phát bóng dài vượt tuyến', role: 'Chỉnh lực phát dài mở cơ hội phản công nhanh' },
];
export const LIVE_MATCH_STORAGE_KEY = 'football_5v5_live_match_v1';
export const CAMERA_PRESET_STORAGE_KEY = 'football_5v5_camera_v1';
export const CURRENT_SAVE_VERSION = 4;
export const CURRENT_NOTES_VERSION = 3;
export const MAX_NOTES_PER_STORE = 48;

export const SHOT_STYLE_LABELS: Record<ShotStyle, string> = {
  PLACED_LIGHT: 'Đặt lòng nhẹ chuẩn xác',
  FINESSE_CURVE: 'Xoáy cứa lòng góc xa',
  LOW_DRIVEN: 'Sút sệt căng sát cột',
  POWER_ROCKET: 'Sút uy lực góc cao',
  CHIP_LOB: 'Lốp bóng qua đầu GK 1v1',
  VOLLEY_HEADER: 'Vô-lê / Đánh đầu cận thành',
};

export const SHOT_STYLE_CATALOG: ShotStyleCatalogEntry[] = [
  {
    style: 'PLACED_LIGHT',
    title: '1. Đặt lòng nhẹ (PLACED_LIGHT)',
    tierLabel: 'Lực Nhẹ · Độ chuẩn cao',
    trigger: 'Cự ly gần (<7.5m), chính diện khung thành và góc mở rộng.',
    trajectory: 'Bóng đi tầm thấp 0.2–0.4m (hoặc tầm trung nếu GK lao ra), sai số nhỏ, xoáy nhẹ vào góc trống.',
  },
  {
    style: 'FINESSE_CURVE',
    title: '2. Xoáy cứa lòng 2 hướng (FINESSE_CURVE)',
    tierLabel: 'Xoáy Trái / Phải · 3 tầng Thấp/Xà/Cao',
    trigger: 'Góc chéo biên, sút xa hoặc cần bẻ cong qua hậu vệ/GK (tự chọn xoáy trái hoặc xoáy phải).',
    trajectory: 'Bóng bay đường cung cong ra ngoài né người chắn rồi cuộn gắt vào trong góc gôn; sút càng lực bóng xoáy càng gắt nhưng độ chính xác giảm.',
  },
  {
    style: 'LOW_DRIVEN',
    title: '3. Sút sệt căng (LOW_DRIVEN)',
    tierLabel: 'Lực TB–Cao · Đi sệt nhanh',
    trigger: 'Trong vòng cấm/góc hẹp khi cần bóng đi nhanh sát mặt cỏ.',
    trajectory: 'Đi là là mặt sân (0.18–0.34m) với tốc độ trung bình–cao nhắm sát mép cột dọc.',
  },
  {
    style: 'POWER_ROCKET',
    title: '4. Sút uy lực góc cao (POWER_ROCKET)',
    tierLabel: 'Lực Cao · Tốc độ tối đa',
    trigger: 'Sút xa (>=13.0m) hoặc cần ép thủ môn đẩy bóng/vượt tầm với.',
    trajectory: 'Bóng bay mạnh hướng góc cao 1.4–1.9m (hoặc 0.8–1.2m ở cự ly gần), dễ gây nảy bóng.',
  },
  {
    style: 'CHIP_LOB',
    title: '5. Lốp bóng 1v1 (CHIP_LOB)',
    tierLabel: 'Lực Nhẹ · Quỹ đạo cầu vồng',
    trigger: 'Thủ môn đối phương dâng cao (>3.2m) hoặc lao ra đối mặt (<6.0m).',
    trajectory: 'Bấm bóng bổng qua đầu tầm với GK rồi rơi xuống dưới xà ngang.',
  },
  {
    style: 'VOLLEY_HEADER',
    title: '6. Vô-lê / Đánh đầu (VOLLEY_HEADER)',
    tierLabel: 'Lực TB · Dứt điểm bóng sống',
    trigger: 'Bóng nảy/treo trên không (>=0.42m) hoặc đánh đầu (>=1.15m), tách biệt hoàn toàn với ghi chú bóng sệt.',
    trajectory: 'Đón điểm rơi dứt điểm một chạm hoặc đánh đầu găm góc trống.',
  },
];

export const PASS_STYLE_LABELS: Record<PassStyle, string> = {
  SHORT_SAFE: 'Chuyền sệt ngắn chuẩn',
  MEDIUM_RELAY: 'Chuyền trung bình chuyển tiếp',
  LONG_DIRECT: 'Chuyền dài vượt tuyến',
  THROUGH_GROUND: 'Chọc khe sệt tách tuyến',
  THROUGH_LOB: 'Chọc khe bổng / Bổng qua người',
  BACK_SHIELD_PASS: 'Che lưng gặt về chuyền an toàn',
  SQUARE_CROSS: 'Căng ngang cột xa',
};

export const PASS_STYLE_CATALOG: PassStyleCatalogEntry[] = [
  {
    style: 'SHORT_SAFE',
    title: '1. Chuyền sệt ngắn chuẩn (SHORT_SAFE)',
    tierLabel: 'Cự ly <8m · Chính xác cao',
    trigger: 'Đồng đội đứng thoáng ở cự ly gần và hành lang chuyền thông thoáng.',
    trajectory: 'Đi sệt lực nhẹ (5.0–9.6 m/s tùy cự ly & ma sát sân) vào chân đồng đội, ít sai số, dễ đỡ bước một.',
  },
  {
    style: 'MEDIUM_RELAY',
    title: '2. Chuyền TB chuyển tiếp (MEDIUM_RELAY)',
    tierLabel: 'Cự ly 8–13m · Giữ nhịp 2 chạm',
    trigger: 'Phối hợp chuyển hướng giữa CB–MF–FW hoặc kéo giãn hàng thủ đối phương.',
    trajectory: 'Bóng đi sệt lực vừa (9.6–16.4 m/s tùy cự ly & độ thoáng khe) đón trước đà di chuyển của đồng đội.',
  },
  {
    style: 'LONG_DIRECT',
    title: '3. Chuyền dài vượt tuyến (LONG_DIRECT)',
    tierLabel: 'Cự ly >=13m (hoặc >=10.5m theo ghi chú) · Lực mạnh thẳng',
    trigger: 'Đổi cánh rộng hoặc phất nhanh lên tuyến trên khi hành lang chuyền trống.',
    trajectory: 'Tốc độ cao sệt (16.0–24.5 m/s tùy cự ly); dễ bị phạt cắt bóng nếu hành lang dưới 75% độ thoáng.',
  },
  {
    style: 'THROUGH_GROUND',
    title: '4. Chọc khe sệt tách tuyến (THROUGH_GROUND)',
    tierLabel: 'Tấn công · Đón đà FW',
    trigger: 'Tiền đạo đang thoát xuống hoặc có khe trống phía trước hàng thủ đối phương.',
    trajectory: 'Đẩy bóng sệt vào khoảng trống trước đà chạy (+2.0 đến +2.2m) để đồng đội bứt tốc đối mặt.',
  },
  {
    style: 'THROUGH_LOB',
    title: '5. Chọc khe bổng / Vượt rào (THROUGH_LOB)',
    tierLabel: 'Bổng qua đầu · Tránh cắt bóng',
    trigger: 'Đường chuyền sệt bị che (<48% hành lang ở cự ly <13.5m) hoặc FW đã chạy ra sau lưng CB.',
    trajectory: 'Bấm bóng bổng qua đầu người chắn để rơi xuống khoảng trống cho đồng đội.',
  },
  {
    style: 'BACK_SHIELD_PASS',
    title: '6. Che lưng gặt về chuyền an toàn (BACK_SHIELD_PASS)',
    tierLabel: 'Thoát pressing · Giữ quyền kiểm soát',
    trigger: 'Bị đối thủ áp sát <2.45m phía trước và đường tiến bị khóa (hoặc ghi chú ưu tiên che lưng).',
    trajectory: 'Quay lưng che bóng rồi chuyền về/ngang hướng an toàn cho CB/MF hoặc GK.',
  },
  {
    style: 'SQUARE_CROSS',
    title: '7. Căng ngang cột xa (SQUARE_CROSS)',
    tierLabel: 'Kiến tạo · Sệt mạnh thẳng vào chân đồng đội',
    trigger: 'Gần khung thành (<14.5m) khi đồng đội (đặc biệt ở cột hai) có góc sút tỷ lệ ăn bàn cao hơn.',
    trajectory: 'Chuyền sệt mạnh đi xà thẳng rất nhanh (14.5–21.5 m/s) ngay vào đúng vị trí đồng đội đứng để sút luôn 1 chạm.',
  },
];

export const DRIBBLE_STYLE_LABELS: Record<DribbleStyle, string> = {
  FIND_PASS_SEAM: 'Rê mở góc tìm khe sơ hở',
  ESCAPE_CHOP: 'Gặt bóng né áp sát giữ an toàn',
  SPACE_ADVANCE: 'Rê bóng chiếm khoảng trống toàn sân',
  ATTACK_BREAKTHROUGH: 'Rê bóng đột phá tìm bàn thắng',
  NUTMEG_DRIBBLE: 'Rê xỏ háng qua người 1v1',
};

export const DRIBBLE_STYLE_CATALOG: DribbleStyleCatalogEntry[] = [
  {
    style: 'FIND_PASS_SEAM',
    title: '1. Rê mở góc tìm khe sơ hở (FIND_PASS_SEAM)',
    tierLabel: 'Mở góc chuyền · Bóng dính chân',
    trigger: 'Đường chuyền bị che chắn; AI rê ngang/chéo giữ bóng dưới chân để mở khe thoáng.',
    trajectory: 'Quét 12 hướng quanh 360° tìm góc có khe chuyền mới >=64% để thả bóng cho đồng đội.',
  },
  {
    style: 'ESCAPE_CHOP',
    title: '2. Gặt bóng né áp sát (ESCAPE_CHOP)',
    tierLabel: 'Thoát vây · Đổi hướng an toàn',
    trigger: 'Bị đối phương áp sát <2.5m phía trước, khe tiến hẹp hoặc sát biên nguy cơ mất bóng cao.',
    trajectory: 'Gập/gặt bóng quay người che chắn rồi chuyền hướng an toàn cho đồng đội khác xoay xở.',
  },
  {
    style: 'SPACE_ADVANCE',
    title: '3. Rê bóng toàn sân (SPACE_ADVANCE)',
    tierLabel: 'Di chuyển tự do · Bất kỳ đâu',
    trigger: 'Không có đối thủ áp sát dưới ngưỡng khoảng trống rê bóng (mặc định 4.0m).',
    trajectory: 'Dẫn bóng sát chân (0.27–0.35m theo kinh nghiệm) nhịp 3.35–4.05 m/s kéo giãn đội hình địch.',
  },
  {
    style: 'ATTACK_BREAKTHROUGH',
    title: '4. Rê đột phá tiến gần gôn (ATTACK_BREAKTHROUGH)',
    tierLabel: 'Thoáng phía trước · Dẫn sát dễ sút',
    trigger: 'Phía trước không có người phòng thủ hoặc không bị kèm cản đường (từ cự ly xa hơn ngưỡng "Cự ly rê tiến gần gôn trước khi sút").',
    trajectory: 'Ưu tiên dẫn bóng sát chân tiến sâu về phía vòng cấm để sút cự ly gần tỷ lệ ăn bàn cao hơn sút xa (hoặc mở góc căng ngang).',
  },
  {
    style: 'NUTMEG_DRIBBLE',
    title: '5. Rê xỏ háng qua người (NUTMEG_DRIBBLE)',
    tierLabel: 'Kỹ thuật 1v1 · Vượt hậu vệ lao tới',
    trigger: 'Hậu vệ đối phương lao thẳng áp sát <1.5m phía trước mặt (hoặc <1.85m khi có ghi chú xỏ háng).',
    trajectory: 'Đẩy bóng qua khe hai chân đối phương làm hậu vệ khựng nhịp rồi bứt tiếp.',
  },
];

export const DEFAULT_BOOKGAME_CONFIG: BookGameConfig = {
  saveVersion: CURRENT_SAVE_VERSION,
  outfieldAI: {
    maxActivePressers: 1,
    passLaneSafetyWeight: 0.72,
    throughBallTrigger: 0.64,
    shotThreshold: 0.42,
    squareCrossBonus: 0.22,
    dribbleUnmarkedDist: 4.0,
    dribbleToCloseShotDist: 10.5,
    nutmegAttemptRate: 0.28,
    cbLastManSlideDist: 2.8,
    fwHelpDefenseTrigger: 0.35,
    fwDualRunSpread: 5.5,
    visionFovDeg: 145,
    offballCommitSec: 0.95,
    headerCooldownSec: 1.5,
  },
  gkAI: {
    rush1v1TriggerDist: 9.8,
    angleNarrowStrength: 0.88,
    baitOpenBias: 0.07,
    parryPowerThreshold: 17.5,
    safePassMinDist: 4.5,
    handReachMeters: 0.86,
    allowCbCommand: true,
  },
  referee: {
    foulStrictness: 0.65,
    fairPlayRadius: 3.8,
    wallDistance: 5.4,
    wallSize: 2,
    matchDurationSec: 360,
  },
  physics: {
    gravity: 22.0,
    turfFriction: 0.985,
    ballRestitution: 0.68,
    postureAlignmentWeight: 0.8,
    weakFootFactor: 0.78,
    lightShotSpeed: 12.8,
    mediumShotSpeed: 19.0,
    highShotSpeed: 25.8,
    lightPassSpeed: 7.5,
    mediumPassSpeed: 13.0,
    highPassSpeed: 18.8,
  },
};

function clampRange(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function clampConfig(cfg: BookGameConfig): BookGameConfig {
  const c = structuredClone(cfg);
  c.saveVersion = CURRENT_SAVE_VERSION;
  c.outfieldAI.maxActivePressers = clampRange(Math.round(c.outfieldAI.maxActivePressers), 1, 2);
  c.outfieldAI.passLaneSafetyWeight = clampRange(c.outfieldAI.passLaneSafetyWeight, 0.2, 1.0);
  c.outfieldAI.throughBallTrigger = clampRange(c.outfieldAI.throughBallTrigger, 0.1, 1.0);
  c.outfieldAI.shotThreshold = clampRange(c.outfieldAI.shotThreshold, 0.15, 0.85);
  c.outfieldAI.squareCrossBonus = clampRange(c.outfieldAI.squareCrossBonus, 0.05, 0.5);
  c.outfieldAI.dribbleUnmarkedDist = clampRange(c.outfieldAI.dribbleUnmarkedDist, 2.0, 7.0);
  c.outfieldAI.dribbleToCloseShotDist = clampRange(c.outfieldAI.dribbleToCloseShotDist, 0, 15.0);
  c.outfieldAI.nutmegAttemptRate = clampRange(c.outfieldAI.nutmegAttemptRate, 0, 0.65);
  c.outfieldAI.cbLastManSlideDist = clampRange(c.outfieldAI.cbLastManSlideDist, 1.5, 4.5);
  c.outfieldAI.fwHelpDefenseTrigger = clampRange(c.outfieldAI.fwHelpDefenseTrigger, 0.1, 0.9);
  c.outfieldAI.fwDualRunSpread = clampRange(c.outfieldAI.fwDualRunSpread, 2.5, 8.5);
  c.outfieldAI.visionFovDeg = clampRange(Math.round(c.outfieldAI.visionFovDeg), 90, 180);
  c.outfieldAI.offballCommitSec = clampRange(c.outfieldAI.offballCommitSec, 0.3, 2.0);
  c.outfieldAI.headerCooldownSec = clampRange(c.outfieldAI.headerCooldownSec, 0.5, 3.0);

  c.gkAI.rush1v1TriggerDist = clampRange(c.gkAI.rush1v1TriggerDist, 5.0, 13.0);
  c.gkAI.angleNarrowStrength = clampRange(c.gkAI.angleNarrowStrength, 0.3, 1.0);
  c.gkAI.baitOpenBias = clampRange(c.gkAI.baitOpenBias, 0, 0.4);
  c.gkAI.parryPowerThreshold = clampRange(c.gkAI.parryPowerThreshold, 12.0, 24.0);
  c.gkAI.safePassMinDist = clampRange(c.gkAI.safePassMinDist, 2.5, 8.0);
  c.gkAI.handReachMeters = clampRange(c.gkAI.handReachMeters, 0.60, 1.12);

  c.referee.foulStrictness = clampRange(c.referee.foulStrictness, 0.2, 1.0);
  c.referee.fairPlayRadius = clampRange(c.referee.fairPlayRadius, 2.5, 6.0);
  c.referee.wallDistance = clampRange(c.referee.wallDistance, 4.0, 7.5);
  c.referee.wallSize = clampRange(Math.round(c.referee.wallSize), 1, 3);
  c.referee.matchDurationSec = clampRange(Math.round(c.referee.matchDurationSec), 120, 1200);

  c.physics.gravity = clampRange(c.physics.gravity, 15, 30);
  c.physics.turfFriction = clampRange(c.physics.turfFriction, 0.95, 0.995);
  c.physics.ballRestitution = clampRange(c.physics.ballRestitution, 0.45, 0.85);
  c.physics.postureAlignmentWeight = clampRange(c.physics.postureAlignmentWeight, 0.3, 1.0);
  c.physics.weakFootFactor = clampRange(c.physics.weakFootFactor, 0.6, 0.95);
  c.physics.lightShotSpeed = clampRange(c.physics.lightShotSpeed, 9.5, 16.5);
  c.physics.mediumShotSpeed = clampRange(c.physics.mediumShotSpeed, 15.5, 22.5);
  c.physics.highShotSpeed = clampRange(c.physics.highShotSpeed, 21.5, 31.0);
  c.physics.lightPassSpeed = clampRange(c.physics.lightPassSpeed, 5.0, 11.0);
  c.physics.mediumPassSpeed = clampRange(c.physics.mediumPassSpeed, 10.0, 17.5);
  c.physics.highPassSpeed = clampRange(c.physics.highPassSpeed, 15.0, 24.5);
  return c;
}

export function migrateSave(raw: unknown): BookGameConfig {
  if (!raw || typeof raw !== 'object') {
    return structuredClone(DEFAULT_BOOKGAME_CONFIG);
  }
  const obj = raw as Partial<BookGameConfig>;
  const prevVersion = typeof obj.saveVersion === 'number' ? obj.saveVersion : 1;
  const upgradedReferee = { ...DEFAULT_BOOKGAME_CONFIG.referee, ...(obj.referee || {}) };
  if ((prevVersion < 2 && obj.referee?.matchDurationSec === 180) || (prevVersion < 4 && obj.referee?.matchDurationSec === 600)) {
    upgradedReferee.matchDurationSec = DEFAULT_BOOKGAME_CONFIG.referee.matchDurationSec;
  }
  const upgradedGK = { ...DEFAULT_BOOKGAME_CONFIG.gkAI, ...(obj.gkAI || {}) };
  if (obj.gkAI?.handReachMeters === 0.82 || obj.gkAI?.handReachMeters === 0.74) {
    upgradedGK.handReachMeters = DEFAULT_BOOKGAME_CONFIG.gkAI.handReachMeters;
  }
  if (obj.gkAI?.angleNarrowStrength === 0.85 || obj.gkAI?.angleNarrowStrength === 0.78) {
    upgradedGK.angleNarrowStrength = DEFAULT_BOOKGAME_CONFIG.gkAI.angleNarrowStrength;
  }
  if (obj.gkAI?.parryPowerThreshold === 16.5 || obj.gkAI?.parryPowerThreshold === 15.5) {
    upgradedGK.parryPowerThreshold = DEFAULT_BOOKGAME_CONFIG.gkAI.parryPowerThreshold;
  }
  if (obj.gkAI?.rush1v1TriggerDist === 9.5 || obj.gkAI?.rush1v1TriggerDist === 9.2) {
    upgradedGK.rush1v1TriggerDist = DEFAULT_BOOKGAME_CONFIG.gkAI.rush1v1TriggerDist;
  }
  if (obj.gkAI?.baitOpenBias === 0.14) {
    upgradedGK.baitOpenBias = DEFAULT_BOOKGAME_CONFIG.gkAI.baitOpenBias;
  }
  const upgradedPhysics = { ...DEFAULT_BOOKGAME_CONFIG.physics, ...(obj.physics || {}) };
  if (obj.physics?.lightShotSpeed === 13.5) upgradedPhysics.lightShotSpeed = DEFAULT_BOOKGAME_CONFIG.physics.lightShotSpeed;
  if (obj.physics?.mediumShotSpeed === 19.5) upgradedPhysics.mediumShotSpeed = DEFAULT_BOOKGAME_CONFIG.physics.mediumShotSpeed;
  if (obj.physics?.highShotSpeed === 26.5) upgradedPhysics.highShotSpeed = DEFAULT_BOOKGAME_CONFIG.physics.highShotSpeed;
  return clampConfig({
    saveVersion: CURRENT_SAVE_VERSION,
    outfieldAI: { ...DEFAULT_BOOKGAME_CONFIG.outfieldAI, ...(obj.outfieldAI || {}) },
    gkAI: upgradedGK,
    referee: upgradedReferee,
    physics: upgradedPhysics,
  });
}

export function loadBookGameConfig(): BookGameConfig {
  try {
    const raw = localStorage.getItem(BOOKGAME_STORAGE_KEY);
    if (!raw) return structuredClone(DEFAULT_BOOKGAME_CONFIG);
    return migrateSave(JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_BOOKGAME_CONFIG);
  }
}

export function saveBookGameConfig(cfg: BookGameConfig): void {
  try {
    localStorage.setItem(BOOKGAME_STORAGE_KEY, JSON.stringify(clampConfig(cfg)));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadLiveMatchSnapshot(): LiveMatchSnapshot | null {
  try {
    const raw = localStorage.getItem(LIVE_MATCH_STORAGE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<LiveMatchSnapshot>;
    if (!data || typeof data !== 'object' || data.version !== 1) return null;
    if (
      typeof data.homeScore !== 'number' ||
      !Number.isFinite(data.homeScore) ||
      typeof data.awayScore !== 'number' ||
      !Number.isFinite(data.awayScore) ||
      typeof data.clockSec !== 'number' ||
      !Number.isFinite(data.clockSec) ||
      (data.half !== 1 && data.half !== 2)
    ) {
      return null;
    }
    if (!data.ball || typeof data.ball !== 'object' || !Number.isFinite(data.ball.x) || !Number.isFinite(data.ball.y) || !Number.isFinite(data.ball.z)) {
      return null;
    }
    if (!Array.isArray(data.players) || data.players.length !== 10) return null;
    if (!data.referee || typeof data.referee !== 'object' || typeof data.referee.phase !== 'string') return null;

    // If a match already finished more than 10 minutes ago, start a fresh match on new visit;
    // otherwise preserve active matches and recent fulltime summaries indefinitely across reloads.
    const savedAt = typeof data.savedAt === 'number' && Number.isFinite(data.savedAt) ? data.savedAt : Date.now();
    if (data.referee.phase === 'FULLTIME' && Date.now() - savedAt > 10 * 60 * 1000) {
      return null;
    }

    return data as LiveMatchSnapshot;
  } catch {
    return null;
  }
}

export function saveLiveMatchSnapshot(snapshot: LiveMatchSnapshot): void {
  try {
    localStorage.setItem(LIVE_MATCH_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearLiveMatchSnapshot(): void {
  try {
    localStorage.removeItem(LIVE_MATCH_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

const VALID_CAMERA_PRESETS: CameraPreset[] = [
  'BROADCAST',
  'TACTICAL',
  'PITCH_SIDE',
  'FOLLOW_BALL',
  'FREE_ORBIT',
];

export function loadCameraPreset(): CameraPreset {
  try {
    const raw = localStorage.getItem(CAMERA_PRESET_STORAGE_KEY) as CameraPreset | null;
    if (raw && VALID_CAMERA_PRESETS.includes(raw)) {
      return raw;
    }
    return 'BROADCAST';
  } catch {
    return 'BROADCAST';
  }
}

export function saveCameraPreset(preset: CameraPreset): void {
  try {
    localStorage.setItem(CAMERA_PRESET_STORAGE_KEY, preset);
  } catch {
    // Ignore storage quota errors
  }
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toNonNegInt(val: unknown, fallback = 0): number {
  const n = toFiniteNumber(val);
  return n === null ? fallback : Math.max(0, Math.round(n));
}

function toCleanString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function filterValidStyles<TStyle extends string>(
  rawAvoid: unknown,
  validStyles: readonly TStyle[],
  excludeStyle?: TStyle
): { styles: TStyle[]; hadInvalidOrDup: boolean } {
  if (!Array.isArray(rawAvoid)) {
    return { styles: [], hadInvalidOrDup: rawAvoid !== undefined };
  }
  const seen = new Set<TStyle>();
  const out: TStyle[] = [];
  let hadInvalidOrDup = false;
  for (const entry of rawAvoid) {
    if (typeof entry !== 'string' || !validStyles.includes(entry as TStyle)) {
      hadInvalidOrDup = true;
      continue;
    }
    const s = entry as TStyle;
    if (s === excludeStyle || seen.has(s)) {
      hadInvalidOrDup = true;
      continue;
    }
    seen.add(s);
    out.push(s);
  }
  return { styles: out, hadInvalidOrDup };
}

function parseStyleStats<TStyle extends string>(
  rawStats: unknown,
  validStyles: readonly TStyle[]
): { stats: Partial<Record<TStyle, StyleOutcomeStat>> | undefined; repaired: boolean } {
  if (rawStats === undefined) return { stats: undefined, repaired: false };
  if (!rawStats || typeof rawStats !== 'object' || Array.isArray(rawStats)) {
    return { stats: undefined, repaired: true };
  }
  const out: Partial<Record<TStyle, StyleOutcomeStat>> = {};
  let hasAny = false;
  let repaired = false;
  for (const [k, v] of Object.entries(rawStats as Record<string, unknown>)) {
    if (!validStyles.includes(k as TStyle) || !v || typeof v !== 'object' || Array.isArray(v)) {
      repaired = true;
      continue;
    }
    const obj = v as Record<string, unknown>;
    const sc = toNonNegInt(obj.successCount, 0);
    const fc = toNonNegInt(obj.failCount, 0);
    if (obj.successCount !== sc || obj.failCount !== fc) repaired = true;
    out[k as TStyle] = { successCount: sc, failCount: fc };
    hasAny = true;
  }
  return { stats: hasAny ? out : undefined, repaired };
}

function pickFallbackValidStyle<TStyle extends string>(
  priority: readonly TStyle[],
  avoidStyles: readonly TStyle[],
  styleStats?: Partial<Record<TStyle, StyleOutcomeStat>>
): TStyle {
  if (styleStats) {
    let bestFromStats: TStyle | null = null;
    let bestWins = -1;
    for (const s of priority) {
      if (avoidStyles.includes(s)) continue;
      const st = styleStats[s];
      if (st && st.successCount > bestWins) {
        bestWins = st.successCount;
        bestFromStats = s;
      }
    }
    if (bestFromStats && bestWins > 0) return bestFromStats;
  }
  return priority.find((s) => !avoidStyles.includes(s)) ?? priority[0];
}

interface ParsedNotesResult<T> {
  ok: true;
  notes: T[];
  needsMigration: boolean;
}

function parseNotesRaw<
  T extends { situationKey: string; points: number; lastUpdatedAt: number }
>(
  raw: string,
  parseItem: (raw: Record<string, unknown>, envelopeVersion?: number) => { note: T; migrated: boolean } | null,
  mergeDuplicate?: (existing: T, incoming: T) => T
): ParsedNotesResult<T> | { ok: false } {
  try {
    const parsed = JSON.parse(raw);
    let rawItems: unknown[];
    let envelopeVersion: number | undefined;
    let fromEnvelope = false;

    if (Array.isArray(parsed)) {
      rawItems = parsed;
    } else if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { notes?: unknown }).notes)
    ) {
      rawItems = (parsed as { notes: unknown[] }).notes;
      envelopeVersion = toFiniteNumber((parsed as { version?: unknown }).version) ?? 1;
      fromEnvelope = true;
    } else {
      return { ok: false };
    }

    let needsMigration = fromEnvelope;
    const dedup = new Map<string, T>();
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        needsMigration = true;
        continue;
      }
      const res = parseItem(item as Record<string, unknown>, envelopeVersion);
      if (!res) {
        needsMigration = true;
        continue;
      }
      if (res.migrated) needsMigration = true;
      const existing = dedup.get(res.note.situationKey);
      if (existing) {
        needsMigration = true;
        if (mergeDuplicate) {
          dedup.set(res.note.situationKey, mergeDuplicate(existing, res.note));
        } else if (
          res.note.lastUpdatedAt > existing.lastUpdatedAt ||
          (res.note.lastUpdatedAt === existing.lastUpdatedAt && res.note.points > existing.points)
        ) {
          dedup.set(res.note.situationKey, res.note);
        }
      } else {
        dedup.set(res.note.situationKey, res.note);
      }
    }
    return {
      ok: true,
      notes: Array.from(dedup.values()).sort((a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt),
      needsMigration,
    };
  } catch {
    return { ok: false };
  }
}

function loadNotesFromStorage<
  T extends { situationKey: string; points: number; lastUpdatedAt: number }
>(
  team: TeamId,
  teamStorageKeys: Record<TeamId, string>,
  legacyStorageKey: string,
  parseItem: (raw: Record<string, unknown>, envelopeVersion?: number) => { note: T; migrated: boolean } | null,
  mergeDuplicate?: (existing: T, incoming: T) => T
): T[] {
  const teamKey = teamStorageKeys[team];
  try {
    const raw = localStorage.getItem(teamKey);
    if (raw !== null) {
      const parsed = parseNotesRaw(raw, parseItem, mergeDuplicate);
      if (!parsed.ok) return [];
      if (parsed.needsMigration) {
        saveNotesToStorage(teamKey, parsed.notes);
      }
      return parsed.notes;
    }
    if (team === 'home') {
      const legacyRaw = localStorage.getItem(legacyStorageKey);
      if (legacyRaw !== null) {
        const migrated = parseNotesRaw(legacyRaw, parseItem, mergeDuplicate);
        if (migrated.ok) {
          saveNotesToStorage(teamKey, migrated.notes);
          return migrated.notes;
        }
      }
    }
    return [];
  } catch {
    return [];
  }
}

function saveNotesToStorage<
  T extends { points?: number; skillXp?: number; emaSuccessRate?: number; lastUpdatedAt?: number }
>(storageKey: string, notes: T[]): void {
  try {
    const trimmed =
      notes.length > MAX_NOTES_PER_STORE
        ? notes
            .slice()
            .sort((a, b) => {
              const scoreA = (a.points ?? 0) * 12 + (a.skillXp ?? 0) * 0.4 + (a.emaSuccessRate ?? 0.5) * 15;
              const scoreB = (b.points ?? 0) * 12 + (b.skillXp ?? 0) * 0.4 + (b.emaSuccessRate ?? 0.5) * 15;
              return scoreB - scoreA || (b.lastUpdatedAt ?? 0) - (a.lastUpdatedAt ?? 0);
            })
            .slice(0, MAX_NOTES_PER_STORE)
        : notes;
    localStorage.setItem(storageKey, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

const VALID_SHOT_STYLES: ShotStyle[] = [
  'PLACED_LIGHT',
  'FINESSE_CURVE',
  'LOW_DRIVEN',
  'POWER_ROCKET',
  'CHIP_LOB',
  'VOLLEY_HEADER',
];

export function buildCanonicalShotLabel(canonicalKey: string): string {
  let ballPrefix = '';
  let baseKey = canonicalKey;
  if (canonicalKey.endsWith('|HEADER')) {
    ballPrefix = 'Đánh đầu · ';
    baseKey = canonicalKey.slice(0, -'|HEADER'.length);
  } else if (canonicalKey.endsWith('|VOLLEY')) {
    ballPrefix = 'Vô-lê · ';
    baseKey = canonicalKey.slice(0, -'|VOLLEY'.length);
  }
  const parts = baseKey.split('|');
  const zoneKey = parts[0];
  if (zoneKey === 'LONG_RANGE') {
    const gkLabel = parts.includes('GK_RUSHED') ? 'GK dâng cao 1v1' : 'GK giữ khung thành';
    return `${ballPrefix}Sút xa (>13.5m) · ${gkLabel}`;
  }
  const zoneLabel =
    zoneKey === 'CLOSE'
      ? 'Cận thành (<7.5m)'
      : zoneKey === 'BOX_EDGE'
        ? 'Rìa vòng cấm (7.5–13.5m)'
        : zoneKey;
  const angleKey = parts[1];
  const angleLabel =
    angleKey === 'CENTER'
      ? 'Chính diện'
      : angleKey === 'WIDE_ANGLED'
        ? 'Góc hẹp biên'
        : 'Góc chéo';
  const gkLabel = parts.includes('GK_RUSHED') ? 'GK dâng cao 1v1' : 'GK giữ khung thành';
  const pressLabel = parts.includes('PRESSED') ? 'Bị áp sát' : 'Khoảng trống';
  return `${ballPrefix}${zoneLabel} · ${angleLabel} · ${gkLabel} · ${pressLabel}`;
}

export function canonicalizeShotSituationKey(
  rawKey: string,
  rawLabel?: string
): { key: string; label: string; changed: boolean } {
  const cleanKey = rawKey.trim();
  if (!cleanKey) return { key: '', label: '', changed: false };

  let ballSuffix = '';
  let baseKey = cleanKey;
  if (cleanKey.endsWith('|HEADER')) {
    ballSuffix = '|HEADER';
    baseKey = cleanKey.slice(0, -'|HEADER'.length);
  } else if (cleanKey.endsWith('|VOLLEY')) {
    ballSuffix = '|VOLLEY';
    baseKey = cleanKey.slice(0, -'|VOLLEY'.length);
  }

  const parts = baseKey.split('|');
  const zoneKey = parts[0];
  if (zoneKey !== 'CLOSE' && zoneKey !== 'BOX_EDGE' && zoneKey !== 'LONG_RANGE') {
    return { key: cleanKey, label: (rawLabel ?? '').trim() || cleanKey, changed: false };
  }

  let canonicalKey = cleanKey;
  if (zoneKey === 'LONG_RANGE') {
    const gkKey = parts.includes('GK_RUSHED') ? 'GK_RUSHED' : 'GK_SET';
    canonicalKey = `LONG_RANGE|${gkKey}${ballSuffix}`;
  } else if (parts.length >= 4) {
    const rawAngle = parts[1];
    const gkKey = parts[2] === 'GK_RUSHED' ? 'GK_RUSHED' : 'GK_SET';
    const pressKey = parts[3] === 'PRESSED' ? 'PRESSED' : 'OPEN';
    let angleBand =
      rawAngle === 'CENTER' ? 'CENTER' : rawAngle === 'WIDE_ANGLED' ? 'WIDE_ANGLED' : 'ANGLED';
    // Old 8-part enriched keys encoded A{deg} in parts[7] and fieldZone in parts[4]
    if (parts.length >= 8 && rawAngle !== 'CENTER') {
      const degMatch = /^A(\d+)$/.exec(parts[7]);
      const angleBucketDeg = degMatch ? parseInt(degMatch[1], 10) : 0;
      if (angleBucketDeg >= 45 || parts[4] === 'BYLINE_BOX') {
        angleBand = 'WIDE_ANGLED';
      }
    }
    canonicalKey = `${zoneKey}|${angleBand}|${gkKey}|${pressKey}${ballSuffix}`;
  }

  const changed = canonicalKey !== cleanKey;
  const trimmedLabel = (rawLabel ?? '').trim();
  const label = changed || !trimmedLabel ? buildCanonicalShotLabel(canonicalKey) : trimmedLabel;
  return { key: canonicalKey, label, changed };
}

export function mergeShotNotes(existing: AIShotNote, incoming: AIShotNote): AIShotNote {
  const isGroundKey =
    !existing.situationKey.endsWith('|HEADER') && !existing.situationKey.endsWith('|VOLLEY');
  const existingValidForKey = !isGroundKey || existing.activeStyle !== 'VOLLEY_HEADER';
  const incomingValidForKey = !isGroundKey || incoming.activeStyle !== 'VOLLEY_HEADER';

  const pickIncoming =
    (!existingValidForKey && incomingValidForKey) ||
    (existingValidForKey === incomingValidForKey &&
      (incoming.points > existing.points ||
        (incoming.points === existing.points &&
          (incoming.successCount > existing.successCount ||
            (incoming.successCount === existing.successCount &&
              incoming.lastUpdatedAt > existing.lastUpdatedAt)))));

  const primary = pickIncoming ? incoming : existing;
  const secondary = pickIncoming ? existing : incoming;

  const successCount = existing.successCount + incoming.successCount;
  const failCount = existing.failCount + incoming.failCount;

  const mergedStats: Partial<Record<ShotStyle, StyleOutcomeStat>> = {};
  let hasStats = false;
  for (const src of [existing, incoming]) {
    if (src.styleStats) {
      for (const [styleKey, st] of Object.entries(src.styleStats) as [ShotStyle, StyleOutcomeStat | undefined][]) {
        if (!st) continue;
        if (isGroundKey && styleKey === 'VOLLEY_HEADER') continue;
        const cur = mergedStats[styleKey] ?? { successCount: 0, failCount: 0 };
        cur.successCount += Math.max(0, Math.round(st.successCount || 0));
        cur.failCount += Math.max(0, Math.round(st.failCount || 0));
        mergedStats[styleKey] = cur;
        hasStats = true;
      }
    } else if (src.avoidStyles.length === 0 && src.status === 'ACTIVE') {
      if (!(isGroundKey && src.activeStyle === 'VOLLEY_HEADER')) {
        const cur = mergedStats[src.activeStyle] ?? { successCount: 0, failCount: 0 };
        cur.successCount += Math.max(0, Math.round(src.successCount || 0));
        cur.failCount += Math.max(0, Math.round(src.failCount || 0));
        mergedStats[src.activeStyle] = cur;
        hasStats = true;
      }
    }
  }

  let points: number;
  if (primary.points > 0 && secondary.points === 0 && secondary.failCount > secondary.successCount) {
    points = Math.max(1, primary.points - 1);
  } else {
    points = clampRange(primary.points + secondary.points, 0, 10);
  }

  const activeStyle =
    isGroundKey && primary.activeStyle === 'VOLLEY_HEADER'
      ? pickFallbackValidStyle(getShotStylePriorityForKey(existing.situationKey), [], hasStats ? mergedStats : undefined)
      : primary.activeStyle;

  const avoidStyles = Array.from(new Set([...existing.avoidStyles, ...incoming.avoidStyles])).filter(
    (s) => s !== activeStyle && !(isGroundKey && s === 'VOLLEY_HEADER')
  );

  const failStreak = primary.points > 0 ? primary.failStreak : Math.max(existing.failStreak, incoming.failStreak);
  const status = points === 0 && (avoidStyles.length > 0 || failStreak > 0) ? 'AVOID_FAILED' : 'ACTIVE';
  const lastUpdatedAt = Math.max(existing.lastUpdatedAt, incoming.lastUpdatedAt);
  const situationLabel = buildCanonicalShotLabel(existing.situationKey);
  const howScored = `Hợp nhất ${successCount} bàn / ${failCount} hỏng · ${SHOT_STYLE_LABELS[activeStyle]} (${points}/10đ)`;

  return {
    version: CURRENT_NOTES_VERSION,
    situationKey: existing.situationKey,
    situationLabel,
    status,
    activeStyle,
    avoidStyles,
    points,
    howScored,
    successCount,
    failCount,
    failStreak,
    ...(hasStats ? { styleStats: mergedStats } : {}),
    lastUpdatedAt,
  };
}

export function getShotStylePriorityForKey(situationKey: string): ShotStyle[] {
  if (situationKey.endsWith('|HEADER')) {
    return ['VOLLEY_HEADER', 'PLACED_LIGHT', 'LOW_DRIVEN', 'POWER_ROCKET', 'FINESSE_CURVE', 'CHIP_LOB'];
  }
  if (situationKey.endsWith('|VOLLEY')) {
    return ['VOLLEY_HEADER', 'LOW_DRIVEN', 'FINESSE_CURVE', 'POWER_ROCKET', 'PLACED_LIGHT', 'CHIP_LOB'];
  }
  const parts = situationKey.split('|');
  const zoneKey = parts[0];
  const angleKey = parts[1];
  const isGkRushed = parts.includes('GK_RUSHED');
  if (isGkRushed) {
    return ['CHIP_LOB', 'LOW_DRIVEN', 'FINESSE_CURVE', 'PLACED_LIGHT', 'POWER_ROCKET'];
  }
  if (zoneKey === 'LONG_RANGE') {
    return ['POWER_ROCKET', 'FINESSE_CURVE', 'LOW_DRIVEN'];
  }
  const isAngled = angleKey === 'ANGLED' || angleKey === 'WIDE_ANGLED';
  if (zoneKey === 'CLOSE') {
    return isAngled
      ? ['LOW_DRIVEN', 'FINESSE_CURVE', 'PLACED_LIGHT', 'POWER_ROCKET', 'CHIP_LOB']
      : ['PLACED_LIGHT', 'LOW_DRIVEN', 'FINESSE_CURVE', 'POWER_ROCKET', 'CHIP_LOB'];
  }
  return isAngled
    ? ['FINESSE_CURVE', 'LOW_DRIVEN', 'POWER_ROCKET', 'PLACED_LIGHT', 'CHIP_LOB']
    : ['LOW_DRIVEN', 'POWER_ROCKET', 'FINESSE_CURVE', 'PLACED_LIGHT', 'CHIP_LOB'];
}

export function normalizeShotNote(
  item: Record<string, unknown>,
  envelopeVersion?: number,
  migrateLegacyGroundVolley = false
): { note: AIShotNote; migrated: boolean } | null {
  const rawSituationKey = toCleanString(item.situationKey);
  if (!rawSituationKey) return null;

  const canonical = canonicalizeShotSituationKey(rawSituationKey, toCleanString(item.situationLabel));
  const situationKey = canonical.key;
  if (!situationKey) return null;

  const itemVersion = toFiniteNumber(item.version) ?? envelopeVersion ?? 1;
  let migrated = itemVersion < CURRENT_NOTES_VERSION || canonical.changed;

  const isGroundKey = !situationKey.endsWith('|HEADER') && !situationKey.endsWith('|VOLLEY');
  const rawStats = parseStyleStats(item.styleStats, VALID_SHOT_STYLES);
  if (rawStats.repaired) migrated = true;

  const rawAvoid = filterValidStyles(item.avoidStyles, VALID_SHOT_STYLES);
  if (rawAvoid.hadInvalidOrDup) migrated = true;

  const rawStyleValid =
    typeof item.activeStyle === 'string' &&
    VALID_SHOT_STYLES.includes(item.activeStyle as ShotStyle);
  const legacyGroundVolley =
    migrateLegacyGroundVolley &&
    itemVersion < CURRENT_NOTES_VERSION &&
    isGroundKey &&
    item.activeStyle === 'VOLLEY_HEADER';

  let activeStyle: ShotStyle;
  let styleRepaired = false;
  if (rawStyleValid && !legacyGroundVolley) {
    activeStyle = item.activeStyle as ShotStyle;
  } else {
    const priority = getShotStylePriorityForKey(situationKey);
    const cleanedGroundAvoid = legacyGroundVolley
      ? rawAvoid.styles.filter((s) => s !== 'VOLLEY_HEADER')
      : rawAvoid.styles;
    activeStyle = pickFallbackValidStyle(priority, cleanedGroundAvoid, rawStats.stats);
    migrated = true;
    styleRepaired = true;
  }

  const avoidStyles = rawAvoid.styles.filter((s) => {
    if (s === activeStyle) {
      migrated = true;
      return false;
    }
    if (legacyGroundVolley && s === 'VOLLEY_HEADER') {
      migrated = true;
      return false;
    }
    return true;
  });

  const successCount = toNonNegInt(item.successCount, 0);
  const failCount = toNonNegInt(item.failCount, 0);
  const failStreak = toNonNegInt(item.failStreak, 0);
  const rawPts = toFiniteNumber(item.points);
  let points = clampRange(Math.round(rawPts ?? successCount * 2), 0, 10);
  if (styleRepaired && !rawStats.stats?.[activeStyle]?.successCount && !legacyGroundVolley) {
    points = 0;
  }
  if (rawPts === null || points !== item.points) migrated = true;

  const status =
    item.status === 'AVOID_FAILED' || (points === 0 && (avoidStyles.length > 0 || failStreak > 0))
      ? 'AVOID_FAILED'
      : 'ACTIVE';
  if (item.status !== status) migrated = true;

  const activeName = SHOT_STYLE_LABELS[activeStyle];
  const rawNote = toCleanString(item.howScored);
  const howScored =
    !rawNote || styleRepaired || (!rawNote.includes(activeName) && status === 'AVOID_FAILED')
      ? `Áp dụng ${activeName} (${points}/10đ)`
      : rawNote;

  const rawTs = toFiniteNumber(item.lastUpdatedAt);
  const lastUpdatedAt = rawTs !== null && rawTs > 0 ? rawTs : Date.now();
  if (rawTs === null || rawTs <= 0) migrated = true;

  const situationLabel = canonical.label;

  const rawSkillXp = toFiniteNumber(item.skillXp);
  const skillXp = rawSkillXp !== null ? Math.max(0, Math.round(rawSkillXp)) : successCount * 10 + failCount * 3;
  const rawEma = toFiniteNumber(item.emaSuccessRate);
  const emaSuccessRate =
    rawEma !== null
      ? clampRange(rawEma, 0.05, 0.99)
      : clampRange((successCount + 1) / (successCount + failCount + 2), 0.05, 0.99);
  const rawPowerBias = toFiniteNumber(item.powerBias);
  const powerBias = rawPowerBias !== null ? clampRange(rawPowerBias, -0.12, 0.12) : 0;
  const rawAngleBias = toFiniteNumber(item.angleSafetyBias);
  const angleSafetyBias = rawAngleBias !== null ? clampRange(rawAngleBias, -0.14, 0.14) : 0;

  return {
    note: {
      version: CURRENT_NOTES_VERSION,
      situationKey,
      situationLabel,
      status,
      activeStyle,
      avoidStyles,
      points,
      howScored,
      successCount,
      failCount,
      failStreak,
      skillXp,
      emaSuccessRate,
      powerBias,
      angleSafetyBias,
      ...(rawStats.stats ? { styleStats: rawStats.stats } : {}),
      lastUpdatedAt,
    },
    migrated,
  };
}

export function loadShotNotes(team: TeamId = 'home'): AIShotNote[] {
  return loadNotesFromStorage(
    team,
    SHOT_NOTES_TEAM_STORAGE_KEYS,
    SHOT_NOTES_STORAGE_KEY,
    (item, envVer) => normalizeShotNote(item, envVer, true),
    mergeShotNotes
  );
}

export function saveShotNotes(notes: AIShotNote[], team: TeamId = 'home'): void {
  const dedup = new Map<string, AIShotNote>();
  for (const raw of notes) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = normalizeShotNote(raw as unknown as Record<string, unknown>, CURRENT_NOTES_VERSION, false)?.note;
    if (!norm) continue;
    const existing = dedup.get(norm.situationKey);
    dedup.set(norm.situationKey, existing ? mergeShotNotes(existing, norm) : norm);
  }
  const normalized = Array.from(dedup.values()).sort(
    (a, b) => b.points - a.points || b.lastUpdatedAt - a.lastUpdatedAt
  );
  saveNotesToStorage(SHOT_NOTES_TEAM_STORAGE_KEYS[team], normalized);
}

const VALID_PASS_STYLES: PassStyle[] = [
  'SHORT_SAFE',
  'MEDIUM_RELAY',
  'LONG_DIRECT',
  'THROUGH_GROUND',
  'THROUGH_LOB',
  'BACK_SHIELD_PASS',
  'SQUARE_CROSS',
];

function normalizeLessonNote<TStyle extends string>(
  item: Record<string, unknown>,
  validStyles: readonly TStyle[],
  styleLabels: Record<TStyle, string>,
  envelopeVersion?: number
): {
  note: {
    version: number;
    situationKey: string;
    situationLabel: string;
    status: 'ACTIVE' | 'AVOID_FAILED';
    activeStyle: TStyle;
    avoidStyles: TStyle[];
    points: number;
    lastReason: string;
    lessonNote: string;
    successCount: number;
    failCount: number;
    failStreak: number;
    styleStats?: Partial<Record<TStyle, StyleOutcomeStat>>;
    lastUpdatedAt: number;
  };
  migrated: boolean;
} | null {
  const situationKey = toCleanString(item.situationKey);
  if (!situationKey) return null;

  const itemVersion = toFiniteNumber(item.version) ?? envelopeVersion ?? 1;
  let migrated = itemVersion < CURRENT_NOTES_VERSION;

  const rawStats = parseStyleStats(item.styleStats, validStyles);
  if (rawStats.repaired) migrated = true;

  const rawAvoid = filterValidStyles(item.avoidStyles, validStyles);
  if (rawAvoid.hadInvalidOrDup) migrated = true;

  const rawStyleValid =
    typeof item.activeStyle === 'string' && validStyles.includes(item.activeStyle as TStyle);

  let activeStyle: TStyle;
  let styleRepaired = false;
  if (rawStyleValid) {
    activeStyle = item.activeStyle as TStyle;
  } else {
    activeStyle = pickFallbackValidStyle(validStyles, rawAvoid.styles, rawStats.stats);
    migrated = true;
    styleRepaired = true;
  }

  const avoidStyles = rawAvoid.styles.filter((s) => {
    if (s === activeStyle) {
      migrated = true;
      return false;
    }
    return true;
  });

  const successCount = toNonNegInt(item.successCount, 0);
  const failCount = toNonNegInt(item.failCount, 0);
  const failStreak = toNonNegInt(item.failStreak, 0);
  const rawPts = toFiniteNumber(item.points);
  let points = clampRange(Math.round(rawPts ?? 0), 0, 10);
  if (styleRepaired && !rawStats.stats?.[activeStyle]?.successCount) {
    points = 0;
  }
  if (rawPts === null || points !== item.points) migrated = true;

  const status =
    item.status === 'AVOID_FAILED' || (points === 0 && (avoidStyles.length > 0 || failStreak > 0))
      ? 'AVOID_FAILED'
      : 'ACTIVE';
  if (item.status !== status) migrated = true;

  const rawTs = toFiniteNumber(item.lastUpdatedAt);
  const lastUpdatedAt = rawTs !== null && rawTs > 0 ? rawTs : Date.now();
  if (rawTs === null || rawTs <= 0) migrated = true;

  const situationLabel = toCleanString(item.situationLabel) || situationKey;
  const lastReason = toCleanString(item.lastReason);
  const lessonNote =
    styleRepaired && !toCleanString(item.lessonNote)
      ? `Áp dụng ${styleLabels[activeStyle]} (${points}/10đ)`
      : toCleanString(item.lessonNote);

  const rawSkillXp = toFiniteNumber(item.skillXp);
  const skillXp = rawSkillXp !== null ? Math.max(0, Math.round(rawSkillXp)) : successCount * 10 + failCount * 3;
  const rawEma = toFiniteNumber(item.emaSuccessRate);
  const emaSuccessRate =
    rawEma !== null
      ? clampRange(rawEma, 0.05, 0.99)
      : clampRange((successCount + 1) / (successCount + failCount + 2), 0.05, 0.99);

  return {
    note: {
      version: CURRENT_NOTES_VERSION,
      situationKey,
      situationLabel,
      status,
      activeStyle,
      avoidStyles,
      points,
      lastReason,
      lessonNote,
      successCount,
      failCount,
      failStreak,
      skillXp,
      emaSuccessRate,
      ...(rawStats.stats ? { styleStats: rawStats.stats } : {}),
      lastUpdatedAt,
    } as {
      version: number;
      situationKey: string;
      situationLabel: string;
      status: 'ACTIVE' | 'AVOID_FAILED';
      activeStyle: TStyle;
      avoidStyles: TStyle[];
      points: number;
      lastReason: string;
      lessonNote: string;
      successCount: number;
      failCount: number;
      failStreak: number;
      skillXp: number;
      emaSuccessRate: number;
      styleStats?: Partial<Record<TStyle, StyleOutcomeStat>>;
      lastUpdatedAt: number;
    },
    migrated,
  };
}

export function normalizePassNote(
  item: Record<string, unknown>,
  envelopeVersion?: number
): { note: AIPassNote; migrated: boolean } | null {
  const base = normalizeLessonNote(item, VALID_PASS_STYLES, PASS_STYLE_LABELS, envelopeVersion);
  if (!base) return null;

  const rawMult = toFiniteNumber(item.speedAdjustMult);
  const speedAdjustMult = rawMult !== null ? clampRange(rawMult, 0.84, 1.18) : 1;
  const multRepaired =
    item.speedAdjustMult !== undefined && (rawMult === null || speedAdjustMult !== item.speedAdjustMult);
  const rawPowerBias = toFiniteNumber(item.powerBias);
  const powerBias = rawPowerBias !== null ? clampRange(rawPowerBias, -0.14, 0.14) : 0;
  const rawLeadBias = toFiniteNumber(item.leadBias);
  const leadBias = rawLeadBias !== null ? clampRange(rawLeadBias, -0.40, 0.55) : 0;

  return {
    note: {
      ...base.note,
      speedAdjustMult,
      powerBias,
      leadBias,
    },
    migrated: base.migrated || multRepaired,
  };
}

export function loadPassNotes(team: TeamId = 'home'): AIPassNote[] {
  return loadNotesFromStorage(team, PASS_NOTES_TEAM_STORAGE_KEYS, PASS_NOTES_STORAGE_KEY, (item, envVer) =>
    normalizePassNote(item, envVer)
  );
}

export function savePassNotes(notes: AIPassNote[], team: TeamId = 'home'): void {
  const normalized = notes
    .map((n) => (n && typeof n === 'object' ? normalizePassNote(n as unknown as Record<string, unknown>, CURRENT_NOTES_VERSION)?.note : null))
    .filter((n): n is AIPassNote => Boolean(n));
  saveNotesToStorage(PASS_NOTES_TEAM_STORAGE_KEYS[team], normalized);
}

const VALID_DRIBBLE_STYLES: DribbleStyle[] = [
  'FIND_PASS_SEAM',
  'ESCAPE_CHOP',
  'SPACE_ADVANCE',
  'ATTACK_BREAKTHROUGH',
  'NUTMEG_DRIBBLE',
];

export function normalizeDribbleNote(
  item: Record<string, unknown>,
  envelopeVersion?: number
): { note: AIDribbleNote; migrated: boolean } | null {
  return normalizeLessonNote(item, VALID_DRIBBLE_STYLES, DRIBBLE_STYLE_LABELS, envelopeVersion);
}

export function loadDribbleNotes(team: TeamId = 'home'): AIDribbleNote[] {
  return loadNotesFromStorage(team, DRIBBLE_NOTES_TEAM_STORAGE_KEYS, DRIBBLE_NOTES_STORAGE_KEY, (item, envVer) =>
    normalizeDribbleNote(item, envVer)
  );
}

export function saveDribbleNotes(notes: AIDribbleNote[], team: TeamId = 'home'): void {
  const normalized = notes
    .map((n) => (n && typeof n === 'object' ? normalizeDribbleNote(n as unknown as Record<string, unknown>, CURRENT_NOTES_VERSION)?.note : null))
    .filter((n): n is AIDribbleNote => Boolean(n));
  saveNotesToStorage(DRIBBLE_NOTES_TEAM_STORAGE_KEYS[team], normalized);
}

const VALID_GK_CATEGORIES: GKSkillCategory[] = [
  'SAVE_NEAR_LOW',
  'SAVE_FAR_CURVE',
  'SAVE_HIGH_TOP_A',
  'CLOSE_1V1',
  'DISTRIBUTE_SHORT',
  'DISTRIBUTE_LONG',
];

export function normalizeGKSkillNote(
  item: Record<string, unknown>
): { note: GKSkillNote; migrated: boolean } | null {
  const rawCat = toCleanString(item.situationKey) as GKSkillCategory;
  if (!VALID_GK_CATEGORIES.includes(rawCat)) return null;
  const successCount = toNonNegInt(item.successCount, 0);
  const failCount = toNonNegInt(item.failCount, 0);
  const failStreak = toNonNegInt(item.failStreak, 0);
  const points = clampRange(Math.round(toFiniteNumber(item.points) ?? successCount * 2), 0, 10);
  const skillXp = Math.max(0, Math.round(toFiniteNumber(item.skillXp) ?? successCount * 10 + failCount * 3));
  const emaSuccessRate = clampRange(
    toFiniteNumber(item.emaSuccessRate) ?? (successCount + 1) / (successCount + failCount + 2),
    0.05,
    0.99
  );
  const rushAggressionBias = clampRange(toFiniteNumber(item.rushAggressionBias) ?? 0, -0.95, 1.15);
  const curveReadGain = clampRange(toFiniteNumber(item.curveReadGain) ?? 1.0, 0.85, 1.32);
  const dangerZoneBias = clampRange(toFiniteNumber(item.dangerZoneBias) ?? 0, -0.25, 0.25);
  const distPowerBias = clampRange(toFiniteNumber(item.distPowerBias) ?? 0, -0.10, 0.12);
  const status = item.status === 'AVOID_FAILED' || (points === 0 && failStreak > 0) ? 'AVOID_FAILED' : 'ACTIVE';
  const lastUpdatedAt = toFiniteNumber(item.lastUpdatedAt) ?? Date.now();
  return {
    note: {
      version: CURRENT_NOTES_VERSION,
      situationKey: rawCat,
      situationLabel: GK_SKILL_LABELS[rawCat],
      status,
      points,
      skillXp,
      emaSuccessRate,
      rushAggressionBias,
      curveReadGain,
      dangerZoneBias,
      distPowerBias,
      lastReason: toCleanString(item.lastReason),
      lessonNote: toCleanString(item.lessonNote),
      successCount,
      failCount,
      failStreak,
      lastUpdatedAt,
    },
    migrated: toFiniteNumber(item.version) !== CURRENT_NOTES_VERSION,
  };
}

export function loadGKNotes(team: TeamId = 'home'): GKSkillNote[] {
  try {
    const raw = localStorage.getItem(GK_NOTES_TEAM_STORAGE_KEYS[team]);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const map = new Map<GKSkillCategory, GKSkillNote>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const res = normalizeGKSkillNote(item as Record<string, unknown>);
      if (res) map.set(res.note.situationKey, res.note);
    }
    return Array.from(map.values()).sort((a, b) => b.skillXp - a.skillXp || b.lastUpdatedAt - a.lastUpdatedAt);
  } catch {
    return [];
  }
}

export function saveGKNotes(notes: GKSkillNote[], team: TeamId = 'home'): void {
  try {
    const dedup = new Map<GKSkillCategory, GKSkillNote>();
    for (const n of notes) {
      if (!n || typeof n !== 'object') continue;
      const res = normalizeGKSkillNote(n as unknown as Record<string, unknown>);
      if (res) dedup.set(res.note.situationKey, res.note);
    }
    localStorage.setItem(GK_NOTES_TEAM_STORAGE_KEYS[team], JSON.stringify(Array.from(dedup.values())));
  } catch {
    // Ignore storage quota errors
  }
}

export const BOOKGAME_DOCUMENTATION: BookGameSectionDoc[] = [
  {
    id: 'outfield',
    title: '1. Hành Vi Cầu Thủ 1-1-2 (8 AI Outfield)',
    subtitle: 'Giữ đội hình CB - MF - 2x FW, chống bu bóng, chuyền/rê/sút/chạy chỗ thông minh',
    rules: [
      {
        code: 'VIS-01',
        title: 'Tầm nhìn thực tế (Hidden FOV) & Quét tỷ lệ',
        detail: 'Cả 10 cầu thủ đều có nón tầm nhìn thực tế theo hướng mặt. AI xoay người quan sát bóng/đồng đội trước khi chọn phương án, tính phần trăm an toàn đường chuyền, đường chuyền chuyển tiếp (2 nhịp) và góc sút.',
      },
      {
        code: 'POS-02',
        title: 'Xoá Mỏ Neo · 2 Tiền Đạo Chạy Trống & Chạy Chỗ Kép Trên Sân Đối Thủ',
        detail: 'Không khoá mỏ neo cứng cho cả 10 cầu thủ; 2 tiền đạo không kèm CB/MF đối thủ mà liên tục chạy chỗ tìm khoảng trống dễ nhận đường chuyền và phối hợp chạy chỗ kép trên sân đối phương (tự động đổi chỗ ngay nếu bị kèm chặt hoặc bị che khe).',
      },
      {
        code: 'TRAP-03',
        title: 'Đỡ Bóng Cao 3 Hướng, Đánh Đầu Chuyền/Ghi Bàn & Vô-lê 1 Chạm',
        detail: 'Khi nhận bóng bổng/cao (cả 2 đội), AI quét 3 hành lang phía trước (thẳng, ngoặt xéo vào trong lấy góc sút, kéo ra biên) và tách biệt đối thủ đuổi sau lưng với người chặn trước mặt. Nếu bị bám sau lưng và phía trước thoáng thì hãm gọn xuống chân kéo ra biên hoặc ngoặt xéo vào trong sút; chỉ đánh đầu về khi bị kèm quá sát trước mặt (< 1.65m). Bóng nảy tầm chân (0.42–1.15m) tự động nhận diện sút vô-lê. Đánh đầu tách 2 cơ chế: đánh đầu ghi bàn gần khung thành (ưu tiên dứt điểm ngay trong vòng cấm khi nhận phạt góc/đá biên) và đánh đầu chuyền (nếu bị chắn sẽ đánh bổng cao và xa về đồng đội an toàn).',
      },
      {
        code: 'PASS-04',
        title: 'Chuyền + Sút, Căng Ngang Sệt Thẳng & Ghi chú Lực Chuyền (+2đ / -1đ)',
        detail: 'Căng ngang đi sệt mạnh xà thẳng rất nhanh vào đúng chỗ đồng đội đứng để dứt điểm 1 chạm. Chuyền chuẩn lực dính chân đồng đội +2đ (tối đa 10đ); chuyền hỏng trừ -1đ và tự hiệu chỉnh lực chuyền (duy trì cả khi đạt 10/10đ). Khi 0đ bị trừ tiếp sẽ xoay vòng đổi phương án.',
      },
      {
        code: 'DRIB-05',
        title: 'Rê Bóng Toàn Sân & Tiến Gần Khung Thành Khi Thoáng (+2đ / -1đ)',
        detail: 'Rê bóng giữ sát dưới chân trên mọi khu vực sân để mở khe sơ hở hoặc góc sút (+2đ tối đa 10đ, mức ảnh hưởng tăng dần từ 1–10đ); khi phía trước không có người phòng thủ hoặc không bị kèm chắn và còn xa hơn ngưỡng "Cự ly rê tiến gần gôn trước khi sút", AI ưu tiên rê tiến sát khung thành cho dễ sút thay vì sút xa; mất bóng hoặc bí khe bị trừ -1đ giảm ưu tiên, 0đ trừ tiếp sẽ xoay vòng đổi bài rê.',
      },
      {
        code: 'SHOT-06',
        title: 'Chấm Điểm Kiểu Sút Theo Thế Bóng Gọn & Vòng Lặp (+2đ / -1đ)',
        detail: 'AI quét 7 lát cắt khung thành, chấm tỷ lệ thành bàn của mọi kiểu sút theo các thế bóng chuẩn đối xứng Trái/Phải (Cận thành, Rìa vòng cấm, Sút xa gom gọn, Đánh đầu & Vô-lê) và tránh sút mù góc hẹp nếu còn phương án rê/chuyền. Ghi bàn +2đ ưu tiên cao; sút hỏng -1đ và xoay vòng kiểu sút khi 0đ.',
      },
      {
        code: 'CB-07',
        title: 'CB Khóa 1/4 Sân · Kèm Sát Hướng Nhà & MF Kèm FW Còn Lại',
        detail: 'CB giữ cứng cự ly trong 1/4 sân nhà (<= 9m tính từ vạch gôn nhà) cả khi công lẫn thủ, không dâng cao bỏ vị trí. CB kèm sát tiền đạo đối thủ theo hướng che khung thành nhà (khóa trục ngang trong phạm vi vòng cấm, không bị kéo dạt ra biên), đọc chân thuận và áp sát/ám sát nhanh người giữ bóng. MF khóa chặt FW còn lại khi phòng thủ (nhưng vẫn dâng hỗ trợ tam giác tấn công trong giới hạn kịp lui về).',
      },
      {
        code: 'STA-08',
        title: 'Thể Lực Chọn Lọc & Gợi Ý Chiến Thuật Sau Trận',
        detail: 'Mỗi cầu thủ có thể lực thực 0–100: chạy bứt tốc tiêu hao nhanh, đi bộ/giữ vị trí giúp hồi phục. Khi thể lực thấp AI ưu tiên giữ khối thay vì đuổi bóng vô ích. Sau trận hệ thống phân tích mất bóng giữa sân, phản công và thể lực để gợi ý chỉnh thanh trượt.',
      },
    ],
  },
  {
    id: 'gk',
    title: '2. Hành Vi Thủ Môn (2 AI GK)',
    subtitle: 'Phản xạ người thật, không nhảy sút sệt, 3 vùng ôm/đẩy bóng, kiểm tra chạm sub-step & ám sát khép góc 1v1',
    rules: [
      {
        code: 'GK-01',
        title: 'Đọc Sút Xoáy · Độ Trễ Phản Xạ Người Thật · Bay 5 Góc Độ',
        detail: 'GK đứng rời vạch vôi hợp lý (~1.4–2.05m khi bóng xa, tránh bị lốp rẻ tiền), đọc quỹ đạo xoáy (Magnus) sớm/giữa quỹ đạo và kiểm tra va chạm theo từng sub-step vật lý để không bị bóng sút cực mạnh xuyên tay. Mỗi cú sút mới khởi tạo một lần độ trễ phản xạ tự nhiên (0.03–0.07s, tăng khi bóng nhanh/xoáy/bị che mắt/lệch trụ) và sai số đọc góc nhỏ giảm dần theo thời gian; bay người 5 góc độ Trái/Phải giữ nhịp lướt rơi chậm 1.14s.',
      },
      {
        code: 'GK-02',
        title: 'Không Nhảy Sút Sệt · 3 Vùng Ôm/Đẩy Bóng Theo Quán Tính & Ói Bóng',
        detail: 'GK chỉ bật nhảy thẳng (gkJumpParry) khi bóng thực sự đang trên không và vượt tầm tay đứng (không nhảy hụt trên sút sệt hay bóng nảy thấp). Bắt bóng chia 3 vùng: (1) Vùng ngực trung tâm ôm gọn cả sút nhẹ, TB và sút mạnh đi thẳng vào ngực khi trụ vững/không bị che; (2) Vùng tầm tay thoải mái ôm bóng nhẹ–TB; (3) Vùng với hết tầm hoặc bóng quá mạnh/sát góc buộc phải đẩy/đấm dứt khoát ra biên xa đối thủ nhất hoặc về đồng đội an toàn (có pha trộn quán tính & góc bóng bay tới theo vật lý thực tế). Các pha sút rất mạnh/xoáy/bị che/đang lùi có tỷ lệ nhỏ bắt không dính (ói bóng), ngoài vòng cấm bắt buộc chơi chân.',
      },
      {
        code: 'GK-03',
        title: 'Ám Sát Khép Góc 1v1 · Phanh Giữ Trụ · Đón Chuyền Về Chậm',
        detail: 'Trong tình huống 1v1 thoáng trong vòng cấm, GK dâng áp sát đúng đường phân giác góc sút giữ cự ly ~2.05m, lao ập ôm ngay nếu tiền đạo đẩy bóng dài, chủ động phanh giữ trụ thấp khi đối thủ vung chân sút và giang tay (gkSpread1v1) ở cự ly cận. Khi đã có hậu vệ kèm chắn, GK giữ cự ly gọn (1.45–2.25m) để tránh bị hở góc xa; ở biên hẹp luôn chừa ~1 sải tay cách cột gần. Khi đồng đội chuyền về chậm gần vòng cấm, GK bứt tốc (đối xứng 2 đội) tới điểm đón an toàn ôm gọn thay vì đứng chờ.',
      },
      {
        code: 'GK-04',
        title: 'Quan Sát Nhận Diện Trước Khi Chuyền · Ném Nửa Sân · Phát Chân Vượt Tuyến',
        detail: 'Khi ôm bóng an toàn GK dừng quan sát nhận diện khoảng trống trước khi phát động thay vì chuyền vội. Ném tay tối đa nửa sân (sệt vào chân hoặc bổng qua đầu đồng đội bị che); phát chân (gkPunt) khi dâng ngoài vòng cấm hoặc vượt tuyến cho tiền đạo.',
      },
      {
        code: 'GK-05',
        title: 'Phạt Góc Chủ Động (Cột 2) · Góc Căng Cột Hai & Cứu Vạch Vôi',
        detail: 'Khi chống phạt góc (cả 2 đội), GK đứng cao vừa phải ngang tiền đạo đối phương: bóng tạt tầm cao vừa đủ tầm tay thì bật nhảy bắt gọn, bóng tạt thấp thì chạy ra đón bắt bằng chân/tay trên mặt cỏ thay vì nhảy hụt; bóng quá cao về cột hai thì quay về bay hết tầm cứu may rủi. Các cú sút cực căng sát góc chữ A hoặc cột hai khi GK phải với hết đầu ngón tay vẫn có cửa sượt tay thành bàn. Với bóng lỏng sát vạch vôi, GK không đứng nhìn mà bật dậy lao ôm hoặc phá mạnh ra biên.',
      },
    ],
  },
  {
    id: 'referee',
    title: '3. Trọng Tài & Luật Thi Đấu 5v5',
    subtitle: 'Giữ cân bằng trận đấu, ăn mừng về vị trí & chờ đủ đội hình khi phạt',
    rules: [
      {
        code: 'REF-01',
        title: 'Đá Biên & Phạt Góc Chiến Thuật Đủ Công–Thủ (2 Đội)',
        detail: 'Đá biên đối xứng 2 đội: ở 1/3 cuối sân đối thủ, đội công đưa 2 người vào vòng cấm khóa tầm xoay xở của GK (di chuyển nhẹ tách người trong cửa sổ quan sát 0–3s, có thể đánh đầu/sút 1 chạm ngay), CB giữ 1/4 sân nhà; đội thủ đưa GK nhô cao nhẹ bắt bóng bổng, CB lùi vào vòng cấm kèm mục tiêu chính, MF kèm người còn lại và 2 FW kèm 2 cầu thủ còn lại (giữ đúng Fair-Play Radius). Phạt góc đối xứng: đội công bố trí mũi nhọn trong vòng cấm/cột hai, MF tuyến hai, CB 1/4 sân nhà; đội thủ GK đứng cao ngang tiền đạo, CB chắn trước mặt nhìn góc phạt, MF kèm cột hai/tuyến hai và 2 FW chờ phản công. Trọng tài chờ toàn bộ cầu thủ vào vị trí mới thổi còi cho đá.',
      },
      {
        code: 'REF-02',
        title: 'Ăn Mừng Về Vị Trí & Trọng Tài Chờ Đủ Đội Hình Khi Phạt',
        detail: 'Sau khi ghi bàn, bóng dừng hẳn (cấm sút bồi), đội ghi bàn ăn mừng ngắn rồi cả 10 cầu thủ chạy về vị trí giao bóng. Khi phạm lỗi hoặc bóng chết, trọng tài giữ bóng chờ người đá phạt, hàng rào và đối thủ giữ đủ Fair-Play Radius mới thổi còi cho đá.',
      },
      {
        code: 'REF-03',
        title: 'Dựng Hàng Rào & Phạt Penalty',
        detail: 'Sút phạt trực tiếp ngoài vòng cấm: đội phòng ngự tự động dựng hàng rào chắn góc gần theo cự ly chuẩn. Phạm lỗi trong vòng cấm: thổi Penalty 1v1 (không hàng rào, các cầu thủ khác đứng ngoài vòng cấm).',
      },
      {
        code: 'REF-04',
        title: 'Vật Lý Cột Dọc / Xà Ngang, Bóng Đứng Yên & Lưới Hãm Mềm',
        detail: 'Bóng đứng yên hoàn toàn (cả vận tốc lẫn độ xoay) khi giao bóng, phạt góc và đá biên trước khi tác động. Va chạm cột dọc, xà ngang (chia 6 bước phụ với cú sút cực mạnh > 21 m/s) tính phản xạ theo tốc độ, ma sát tiếp tuyến và độ xoay; trận đấu vẫn tiếp tục khi bóng dội xà/cột bật vào sân và chỉ tính bàn/phạt biên khi toàn bộ quả bóng vượt hẳn vạch vôi. Bóng có lực cản không khí theo bình phương vận tốc (sút mạnh lao vút rồi chậm dần), ma sát cỏ, bóng đổ mờ dần theo độ cao, và lưới hãm mềm đến khi dừng hẳn.',
      },
    ],
  },
  {
    id: 'physics',
    title: '4. Vật Lý Bóng, Thanh Lực Sút & Lực Chuyền Riêng Biệt',
    subtitle: '3 mức lực Sút & Chuyền riêng + quy luật Lực tỷ lệ nghịch Độ chính xác + tư thế',
    rules: [
      {
        code: 'PHY-01',
        title: '3 Mức Lực Sút & Lực Chuyền Riêng Biệt (10 cầu thủ cả hai đội)',
        detail: 'Nhẹ: Banh đi chậm nhẹ, độ chính xác cao nhất (~88–96%). Trung bình (TB): Tốc độ cân bằng vừa phải, độ chính xác cao (~75–88%). Cao: Banh bay nhanh mạnh tối đa nhưng độ chính xác thấp (~32–56%), dễ lệch cột hoặc vọt xà. Thanh Lực Chuyền và Thanh Lực Sút hiển thị tách biệt trên HUD.',
      },
      {
        code: 'PHY-02',
        title: 'Tư thế & Chân thuận',
        detail: 'Cầu thủ có chân thuận riêng (Trái/Phải). Đúng tư thế hướng về mục tiêu và đá bằng chân thuận giữ nguyên tốc độ và chuẩn xác cao; trái tư thế hoặc chân nghịch giảm lực theo Weak Foot Factor và tăng độ lệch.',
      },
      {
        code: 'PHY-03',
        title: 'Tách Nhận Diện Góc Sút khỏi Phản Xạ Thủ Môn',
        detail: 'Hệ thống sút chỉ đánh giá góc mở khung thành và vị trí đứng của GK (tuyệt đối không đọc animation bay người hay đoán hướng cứu thua của GK để ép góc). Bàn thắng phụ thuộc vào góc sút, lực sút vs độ chính xác và phản xạ bay người thực tế của GK.',
      },
    ],
  },
];

export function createEmptyTeamTelemetry(): TeamTacticalTelemetry {
  return {
    passesAttempted: 0,
    passesCompleted: 0,
    midfieldTurnovers: 0,
    countersConceded: 0,
    shotsAttempted: 0,
    shotsBlocked: 0,
    shotsSavedOrMissed: 0,
    staminaSamples: 0,
    staminaSum: 0,
    lowStaminaSec: 0,
  };
}

export function summarizeTeamTelemetry(raw: TeamTacticalTelemetry): TeamTacticalSummary {
  const passAccuracyPct =
    raw.passesAttempted > 0 ? Math.round((raw.passesCompleted / raw.passesAttempted) * 100) : 100;
  const avgStaminaPct =
    raw.staminaSamples > 0 ? Math.round(clampRange(raw.staminaSum / raw.staminaSamples, 0, 100)) : 100;
  return {
    passesAttempted: raw.passesAttempted,
    passesCompleted: raw.passesCompleted,
    passAccuracyPct,
    midfieldTurnovers: raw.midfieldTurnovers,
    countersConceded: raw.countersConceded,
    shotsAttempted: raw.shotsAttempted,
    shotsBlocked: raw.shotsBlocked,
    shotsSavedOrMissed: raw.shotsSavedOrMissed,
    avgStaminaPct,
    lowStaminaSec: Math.round(raw.lowStaminaSec * 10) / 10,
  };
}

function readSliderValue(config: BookGameConfig, targetKey: TacticalSliderTarget): number {
  const field = targetKey.replace('outfieldAI.', '') as keyof BookGameConfig['outfieldAI'];
  return Number(config.outfieldAI[field]);
}

export function applyTacticalRecommendation(
  config: BookGameConfig,
  rec: TacticalRecommendation
): BookGameConfig {
  const next = structuredClone(config);
  const field = rec.targetKey.replace('outfieldAI.', '') as keyof BookGameConfig['outfieldAI'];
  (next.outfieldAI[field] as number) = rec.suggestedValue;
  return clampConfig(next);
}

export function generatePostMatchTacticalAdvice(
  telemetryByTeam: Record<TeamId, TeamTacticalTelemetry>,
  shotNotesByTeam: Record<TeamId, AIShotNote[]>,
  passNotesByTeam: Record<TeamId, AIPassNote[]>,
  dribbleNotesByTeam: Record<TeamId, AIDribbleNote[]>,
  config: BookGameConfig
): TacticalRecommendation[] {
  const candidates: Array<TacticalRecommendation & { priorityScore: number }> = [];
  const teamNames: Record<TeamId, string> = {
    home: 'Đội Xanh (Home)',
    away: 'Đội Đỏ (Away)',
  };

  for (const team of ['home', 'away'] as const) {
    const tel = telemetryByTeam[team];
    const sum = summarizeTeamTelemetry(tel);
    const label = teamNames[team];
    const shotNotes = shotNotesByTeam[team] || [];
    const passNotes = passNotesByTeam[team] || [];
    const dribbleNotes = dribbleNotesByTeam[team] || [];

    const passFails = passNotes.reduce((acc, n) => acc + n.failCount, 0);
    const shotFails = shotNotes.reduce((acc, n) => acc + n.failCount, 0);
    const dribbleFails = dribbleNotes.reduce((acc, n) => acc + n.failCount, 0);

    // 1. Midfield turnovers & passing precision
    const turnoverPressure = tel.midfieldTurnovers + Math.floor(passFails * 0.5);
    if (
      tel.midfieldTurnovers >= 3 ||
      (tel.passesAttempted >= 6 && sum.passAccuracyPct < 72) ||
      turnoverPressure >= 5
    ) {
      const curSafety = readSliderValue(config, 'outfieldAI.passLaneSafetyWeight');
      const suggestedSafety = Math.round(clampRange(curSafety + 0.1, 0.2, 1.0) * 100) / 100;
      if (suggestedSafety - curSafety >= 0.04) {
        candidates.push({
          id: `${team}_pass_safety`,
          team,
          title: 'Giảm mất bóng giữa sân',
          reason: `${label} mất bóng giữa sân ${tel.midfieldTurnovers} lần (tỷ lệ chuyền ${sum.passAccuracyPct}%). Tăng ưu tiên hành lang chuyền an toàn.`,
          targetKey: 'outfieldAI.passLaneSafetyWeight',
          targetLabel: 'Ưu tiên an toàn đường chuyền',
          currentValue: Math.round(curSafety * 100) / 100,
          suggestedValue: suggestedSafety,
          severity: tel.midfieldTurnovers >= 5 || sum.passAccuracyPct < 62 ? 'high' : 'medium',
          priorityScore: tel.midfieldTurnovers * 3 + (100 - sum.passAccuracyPct) * 0.3,
        });
      } else {
        const curThrough = readSliderValue(config, 'outfieldAI.throughBallTrigger');
        const suggestedThrough = Math.round(clampRange(curThrough - 0.1, 0.2, 1.0) * 100) / 100;
        if (curThrough - suggestedThrough >= 0.05) {
          candidates.push({
            id: `${team}_through_trim`,
            team,
            title: 'Hạn chế chọc khe mạo hiểm',
            reason: `${label} chuyền hỏng nhiều ở khu vực giữa (${tel.midfieldTurnovers} turnover). Giảm nhẹ tần suất chọc khe rủi ro.`,
            targetKey: 'outfieldAI.throughBallTrigger',
            targetLabel: 'Tần suất chọc khe',
            currentValue: Math.round(curThrough * 100) / 100,
            suggestedValue: suggestedThrough,
            severity: 'medium',
            priorityScore: tel.midfieldTurnovers * 2.5,
          });
        }
      }
    }

    // 2. Counters conceded behind CB
    if (tel.countersConceded >= 2) {
      const curHelp = readSliderValue(config, 'outfieldAI.fwHelpDefenseTrigger');
      const suggestedHelp = Math.round(clampRange(curHelp + 0.12, 0.1, 0.9) * 100) / 100;
      if (suggestedHelp - curHelp >= 0.05) {
        candidates.push({
          id: `${team}_fw_help_def`,
          team,
          title: 'Bọc lót chống phản công sau lưng CB',
          reason: `${label} dính ${tel.countersConceded} pha phản công nguy hiểm sau lưng trung vệ. Tăng độ nhạy 1 FW lùi hỗ trợ phòng ngự.`,
          targetKey: 'outfieldAI.fwHelpDefenseTrigger',
          targetLabel: 'Độ sâu bóng kéo 1 FW lùi hỗ trợ',
          currentValue: Math.round(curHelp * 100) / 100,
          suggestedValue: suggestedHelp,
          severity: tel.countersConceded >= 3 ? 'high' : 'medium',
          priorityScore: tel.countersConceded * 4.5,
        });
      }
      const curSlide = readSliderValue(config, 'outfieldAI.cbLastManSlideDist');
      const suggestedSlide = Math.round(clampRange(curSlide + 0.4, 1.5, 4.5) * 10) / 10;
      if (suggestedSlide - curSlide >= 0.2) {
        candidates.push({
          id: `${team}_cb_slide`,
          team,
          title: 'Mở rộng tầm xoạc bọc hậu CB',
          reason: `${label} bị khoét sau lưng CB ${tel.countersConceded} lần. Tăng nhẹ cự ly CB can thiệp khẩn cấp.`,
          targetKey: 'outfieldAI.cbLastManSlideDist',
          targetLabel: 'Cự ly CB xoạc khẩn cấp',
          currentValue: Math.round(curSlide * 10) / 10,
          suggestedValue: suggestedSlide,
          unit: 'm',
          severity: 'medium',
          priorityScore: tel.countersConceded * 2.6,
        });
      }
    }

    // 3. Shot quality & blocked/missed finishing
    const wastedRate =
      tel.shotsAttempted >= 4
        ? (tel.shotsBlocked + tel.shotsSavedOrMissed) / tel.shotsAttempted
        : 0;
    if (tel.shotsBlocked >= 2 || (tel.shotsAttempted >= 5 && wastedRate >= 0.72) || shotFails >= 4) {
      const curClose = readSliderValue(config, 'outfieldAI.dribbleToCloseShotDist');
      const suggestedClose = Math.round(clampRange(curClose + 1.5, 0, 15) * 10) / 10;
      if (suggestedClose - curClose >= 0.8) {
        candidates.push({
          id: `${team}_dribble_closer`,
          team,
          title: 'Dẫn bóng áp sát trước khi sút',
          reason: `${label} có ${tel.shotsBlocked} cú sút bị chắn và ${tel.shotsSavedOrMissed} pha hỏng. Tăng cự ly ưu tiên rê tiến gần gôn hơn.`,
          targetKey: 'outfieldAI.dribbleToCloseShotDist',
          targetLabel: 'Cự ly rê tiến gần gôn trước khi sút',
          currentValue: Math.round(curClose * 10) / 10,
          suggestedValue: suggestedClose,
          unit: 'm',
          severity: tel.shotsBlocked >= 3 ? 'high' : 'medium',
          priorityScore: tel.shotsBlocked * 3.5 + shotFails * 0.8,
        });
      } else {
        const curShot = readSliderValue(config, 'outfieldAI.shotThreshold');
        const suggestedShot = Math.round(clampRange(curShot + 0.08, 0.15, 0.85) * 100) / 100;
        if (suggestedShot - curShot >= 0.04) {
          candidates.push({
            id: `${team}_shot_select`,
            team,
            title: 'Chắt chiu góc sút rõ hơn',
            reason: `${label} sút vội khi góc còn hẹp (${tel.shotsBlocked} lần bị chắn). Nâng nhẹ ngưỡng mở góc trước khi dứt điểm.`,
            targetKey: 'outfieldAI.shotThreshold',
            targetLabel: 'Ngưỡng mở góc sút',
            currentValue: Math.round(curShot * 100) / 100,
            suggestedValue: suggestedShot,
            severity: 'medium',
            priorityScore: tel.shotsBlocked * 3 + tel.shotsSavedOrMissed,
          });
        }
      }
    }

    // 4. Stamina conservation & selective sprint
    if ((tel.staminaSamples > 30 && sum.avgStaminaPct < 60) || tel.lowStaminaSec >= 10) {
      const curPress = readSliderValue(config, 'outfieldAI.maxActivePressers');
      if (curPress > 1) {
        candidates.push({
          id: `${team}_press_conserve`,
          team,
          title: 'Giảm số người áp sát để giữ thể lực',
          reason: `${label} chỉ còn TB ${sum.avgStaminaPct}% thể lực (${Math.round(tel.lowStaminaSec)}s hụt hơi). Hạ Max Pressers xuống 1 người giữ khối đội hình.`,
          targetKey: 'outfieldAI.maxActivePressers',
          targetLabel: 'Số cầu thủ áp sát tối đa',
          currentValue: curPress,
          suggestedValue: 1,
          severity: 'high',
          priorityScore: (100 - sum.avgStaminaPct) * 0.5 + tel.lowStaminaSec,
        });
      } else {
        const curCommit = readSliderValue(config, 'outfieldAI.offballCommitSec');
        const suggestedCommit = Math.round(clampRange(curCommit + 0.2, 0.3, 2.0) * 100) / 100;
        if (suggestedCommit - curCommit >= 0.1) {
          candidates.push({
            id: `${team}_commit_hold`,
            team,
            title: 'Giữ nhịp chạy chỗ tiết kiệm sức',
            reason: `${label} tiêu hao thể lực cao (TB ${sum.avgStaminaPct}%). Tăng nhịp giữ vị trí giúp cầu thủ hồi sức tốt hơn.`,
            targetKey: 'outfieldAI.offballCommitSec',
            targetLabel: 'Nhịp giữ/chờ di chuyển không bóng',
            currentValue: Math.round(curCommit * 100) / 100,
            suggestedValue: suggestedCommit,
            unit: 's',
            severity: 'medium',
            priorityScore: (100 - sum.avgStaminaPct) * 0.35 + tel.lowStaminaSec * 0.5,
          });
        }
      }
    }

    // 5. Attacking synergy from dribble & square cross notes when turnovers are low
    if (dribbleFails >= 3) {
      const curSquare = readSliderValue(config, 'outfieldAI.squareCrossBonus');
      const suggestedSquare = Math.round(clampRange(curSquare + 0.08, 0.05, 0.5) * 100) / 100;
      if (suggestedSquare - curSquare >= 0.04) {
        candidates.push({
          id: `${team}_square_cross`,
          team,
          title: 'Ưu tiên căng ngang cột hai thay vì cố rê',
          reason: `${label} bị cắt rê ${dribbleFails} lần trong ghi chú trận. Tăng điểm thưởng căng ngang sớm cho FW cột hai.`,
          targetKey: 'outfieldAI.squareCrossBonus',
          targetLabel: 'Ưu tiên căng ngang',
          currentValue: Math.round(curSquare * 100) / 100,
          suggestedValue: suggestedSquare,
          severity: 'medium',
          priorityScore: dribbleFails * 2.2,
        });
      }
    }
  }

  candidates.sort((a, b) => {
    const sevDiff = (b.severity === 'high' ? 1 : 0) - (a.severity === 'high' ? 1 : 0);
    if (sevDiff !== 0) return sevDiff;
    return b.priorityScore - a.priorityScore;
  });

  // Deduplicate by shared slider targetKey so "Apply All" applies non-conflicting changes
  const seenKeys = new Set<TacticalSliderTarget>();
  const finalList: TacticalRecommendation[] = [];
  for (const item of candidates) {
    if (seenKeys.has(item.targetKey)) continue;
    seenKeys.add(item.targetKey);
    const { priorityScore: _score, ...rec } = item;
    finalList.push(rec);
    if (finalList.length >= 4) break;
  }
  return finalList;
}

