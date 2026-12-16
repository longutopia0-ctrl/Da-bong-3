# 5v5 AI Football 3D

**Phiên bản:** `v0.11.7`

Mô phỏng bóng đá 5v5 3D thời gian thực vận hành hoàn toàn bởi AI (10 cầu thủ AI: 2 đội × `[GK + CB + MF + 2× FW]` cùng 1 trọng tài 3D), sử dụng Three.js, React, TypeScript, Tailwind CSS và Web Audio API. Người dùng điều khiển camera tự do (chuột/bàn phím trên desktop và cảm ứng đa điểm trên di động) và có thể tinh chỉnh thông số AI, vật lý, luật trọng tài trực tiếp qua menu **BookGame**.

## Tính năng chính

- **Động cơ mô phỏng & Vật lý 3D (`src/engine/`):**
  - Vật lý bóng 3D với bước phụ (sub-stepped), trọng lực, độ nảy mặt cỏ, xoáy Magnus, va chạm cột dọc/xà ngang/khung chữ A và lưới mềm hai chiều (`BallPhysics.ts`).
  - Hệ thống luật trọng tài 5v5 (`RefereeSystem.ts`): ném/đá biên, phạt góc, phát bóng lên, đá phạt trực tiếp có hàng rào, phạt đền 1v1, ăn mừng bàn thắng và chờ khoảng cách Fair-Play.
  - Hai hiệp đấu chuẩn (`H1` / `HALFTIME` / `H2`), đổi sân ở hiệp 2 và luân phiên đội giao bóng.
  - Bộ sinh số ngẫu nhiên theo seed (`SeededRandom.ts`) giúp tái hiện trận đấu chính xác và khôi phục trạng thái qua `MatchSnapshot.ts`.
- **Trí tuệ nhân tạo & Tự học trên thiết bị (`TacticalEvaluation.ts`, `GoalkeeperAI.ts`, `OutfieldAI.ts`, `LearningNotesStore.ts`):**
  - 10 cầu thủ sử dụng nón tầm nhìn thực tế (FOV), tự do di chuyển không neo cứng trong bóng sống, phối hợp chuyền/chọc khe/sút 1 chạm/đánh đầu/rê bóng tìm khe sơ hở.
  - Thủ môn 2 bên đánh giá góc sút, bay người trái/phải/bật nhảy đẩy bóng bổng, chỉ huy CB khi bị trớ, ném tay giới hạn nửa sân nhà và phát bóng chân vượt tuyến.
  - AI tự chấm điểm kinh nghiệm (`+2đ / -1đ`, tối đa `10đ`) cho từng tình huống sút, chuyền và rê bóng, tự hiệu chỉnh lực chuyền và xoay vòng kiểu xử lý ở mốc `0đ`; dữ liệu lưu trực tiếp vào `localStorage`.
- **Giao diện, Camera 3D & BookGame (`src/App.tsx`, `src/components/`):**
  - 5 chế độ camera (`Truyền hình`, `Chiến thuật`, `Sát sân`, `Theo bóng`, `Tự do`) cùng nút điều hướng cảm ứng và tự động điều chỉnh FOV theo màn hình dọc/ngang.
  - HUD hiển thị tỷ số, đồng hồ 2 hiệp, thông báo trọng tài, thanh lực sút AI, tạm dừng, tốc độ `1x / 1.5x / 2x`, âm thanh và nút chơi lại.
  - Menu **BookGame** 5 tab (`Hành vi sút`, `Hành vi chuyền`, `Hành vi rê bóng`, `Điều chỉnh`, `Luật AI`) với 32 thanh trượt cấu hình chia nhóm gập mở và tài liệu luật thi đấu.
  - Tự động lưu/khôi phục trận đấu đang diễn ra trong `localStorage`, giữ màn hình sáng (Screen Wake Lock) và phục hồi ngữ cảnh WebGL nếu bị mất.

## Cấu trúc thư mục

```text
├── src/
│   ├── components/         # Giao diện HUD (MatchHUD.tsx) và BookGame (BookGameModal.tsx)
│   ├── config/             # Hằng số kích thước sân (pitchDimensions.ts) & mặc định/lưu trữ (bookGameDefaults.ts)
│   ├── engine/             # Lõi mô phỏng, vật lý bóng, AI cầu thủ/GK, trọng tài, PRNG, âm thanh, Three.js
│   ├── types/              # Định nghĩa kiểu TypeScript (game.ts)
│   ├── App.tsx             # Vòng lặp cố định (fixed-timestep), camera, lifecycle & kết nối UI
│   └── main.tsx
├── tests/                  # Kiểm thử tự động Vitest (physics, goalkeeper, ai_and_learning, rules_save_loop)
├── PROJECT_BIBLE.md        # Tài liệu kiến trúc & lịch sử phiên bản
└── TASK_PLAN.md            # Danh sách đầu việc & trạng thái kiểm thử dự án
```

## Lệnh chạy & kiểm thử

```bash
npm install        # Cài đặt thư viện
npm run dev        # Khởi chạy dev server tại cổng 3000
npm run lint       # Kiểm tra kiểu TypeScript (tsc --noEmit)
npm test           # Chạy toàn bộ unit & integration test (vitest run)
npm run build      # Kiểm tra TypeScript và đóng gói production (vite build)
```