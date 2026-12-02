# Plexus

## Chat commands (server API)

`GET /api/chat-commands?scope=coordinator|agent&project=<project-id>` returns command names, kinds, descriptions and argument hints. Built-in commands take precedence over enabled skills and project templates in `.plexus/commands/*.md`. Agent scope includes only commands that apply to an agent.

Send `{ text, sessionId, command: { name, args } }` to `POST /api/projects/:id/messages`. Agent `/message` and `/continue` endpoints accept the same `command` object alongside their existing text/instructions fields. The server stores command metadata with the user message. Controls (`pause`, `resume`, `stop`, `task`, `cancel`, `verify`, `accept`) execute directly without a coordinator model call. `new`, `model`, `attach` and `help` are interface commands.

Project command files use `description` and `argument-hint` frontmatter; their body becomes the message with each `$ARGUMENTS` replaced literally by the supplied arguments. Built-in `plan`, `review` and `fix` templates work the same way. An enabled skill name, such as `/unslop Improve this screen`, loads the full skill instructions and supporting file paths into the prompt. Tasks created in that turn, their descendants and continuations retain the mandatory skill. Required skill files stay in the registry rather than being copied into the user's project.

Coordinator `/compact [focus]` summarizes the active conversation using its current account and model, persists a summary with token estimates, and forgets the CLI session. Subsequent cold prompts use the latest summary plus every later message. Chats compact automatically above the configured context threshold. `/clear` resets the context boundary while preserving visible history; `/context` reports context usage. Failed compaction preserves the prior context and session.

Phần mềm điều phối một nhóm AI (nhiều account Claude Code và Codex) tự phát triển một dự án phần mềm từ documentation tới thành phẩm. Các AI tự đọc tài liệu, tự lập kế hoạch, làm song song, review chéo, kiểm thử, đánh giá theo tiêu chí hoàn thành. Khi một account hết quota, task tự chuyển sang account khác.

- Thiết kế: [docs/01-feasibility-and-architecture.md](docs/01-feasibility-and-architecture.md)
- Kiểm chứng quota: [docs/02-quota-monitoring-feasibility.md](docs/02-quota-monitoring-feasibility.md)
- Cách hệ thống được xây và vận hành: [docs/03-implementation.md](docs/03-implementation.md)

## Yêu cầu

- Node.js ≥ 24 (đã test với 26.8). Không cần cài thêm database: hệ thống dùng `node:sqlite` có sẵn trong Node.
- Git.
- Tuỳ loại account bạn dùng:
  - **Claude Code CLI**: `npm install -g @anthropic-ai/claude-code`
  - **Codex CLI**: `npm install -g @openai/codex`

## Cài đặt

```bash
npm install
```

```bash
npm --prefix ui install
```

```bash
npm run ui:build
```

## Chạy

```bash
npm start
```

Lệnh này chạy daemon và tự mở http://127.0.0.1:4317 (`npm run daemon` chạy daemon mà không mở trình duyệt).

Nếu daemon đang chạy rồi, `npm start` chỉ mở giao diện của daemon đó. Muốn khởi động lại (ví dụ sau khi cập nhật code):

```bash
npm run stop
```

```bash
npm start
```

`npm run stop` dừng daemon an toàn. Task đang chạy được giữ lại và tự chạy tiếp ở lần khởi động sau. Daemon chạy nền độc lập với giao diện: đóng trình duyệt thì Plexus vẫn chạy.

Dữ liệu (database, thư mục đăng nhập của từng account, roles, skills, worktree, log) nằm ở `%APPDATA%\plexus` trên Windows, `~/.plexus` trên macOS/Linux. Đổi vị trí bằng biến `PLEXUS_HOME`, đổi cổng bằng `PLEXUS_PORT`.

## Desktop app (Windows, Linux)

Bản desktop chạy cùng daemon và dữ liệu như trên, kèm icon ở khay hệ thống. Đóng cửa sổ thì Plexus vẫn chạy nền. Chi tiết: [docs/04-desktop-app-feasibility.md](docs/04-desktop-app-feasibility.md).

```bash
npm --prefix desktop install
```

```bash
npm run desktop
```

Lệnh trên chạy app từ mã nguồn. Muốn tạo bộ cài:

- Windows: `npm run desktop:win` → `desktop/release/Plexus Setup <version>.exe`
- Linux (chạy trên máy Linux): `npm run desktop:linux` → `.deb` và `.tar.gz`

Bản cài không cần Node.js (app có Node riêng). Vẫn cần git, Claude Code CLI và/hoặc Codex CLI như mục Yêu cầu.

## Bắt đầu nhanh

1. **Accounts → Add account.** Chọn Claude hoặc Codex. Mỗi account có thư mục đăng nhập riêng, nên thêm được nhiều account cùng loại.
2. Bấm **Log in**. Một cửa sổ terminal mở ra; bạn đăng nhập trên trình duyệt một lần là xong.
3. **＋ New project.** Chọn thư mục chứa documentation (ví dụ `docs/`, `README`, `GOAL.md`), ghi mục tiêu, bấm **Create**.
   - Plexus kiểm tra tài liệu trước. Nếu không có goal và docs, hoặc docs chưa nói rõ cần xây gì, Plexus dừng lại hỏi bạn trong Chat thay vì tự đoán.
   - **How to build**: `Auto` (mặc định) để analyst chọn. Project vừa và nhỏ do **một agent** làm từ đầu tới cuối; chỉ việc lớn, tách được thành nhiều phần độc lập mới chạy theo team song song.
4. Theo dõi tiến độ ở các tab:
   - **Chat**: hỏi tiến độ hoặc đưa chỉ đạo mới cho Plexus. Yêu cầu xây/sửa gì đó trong Chat được Coordinator tự làm như một agent (model của Coordinator), kể cả khi project chưa Start.
   - **Tasks**: bảng công việc.
   - **Activity**: output trực tiếp của các agent.
   - **Memory**: bộ nhớ chung mà mọi agent đọc.
   - **Report**: báo cáo cuối.
5. Plexus sai hướng thì bấm **Pause** hoặc **Stop**, rồi nhắn chỉ đạo trong Chat. Những thay đổi lớn hiện dưới dạng đề xuất để bạn **Approve** trước khi áp dụng.

Kết quả nằm trong chính thư mục project (nhánh `main`). Báo cáo cuối ở `.plexus/REPORT.md`.

## Yêu cầu trong Chat

**Request** (Yêu cầu) gom các task làm cho cùng một việc được giao trong Chat, kể cả khi việc đó đi qua nhiều phiên chat. Mỗi project đánh số riêng `R1`, `R2`, ...; Network hiển thị task của mỗi Request trong một lane. Đường nét liền có mũi tên nghĩa là **phụ thuộc** (phải xong trước). Đường nét đứt màu tím nghĩa là **xây trên** (`follows`): task chỉnh tiếp kết quả của task trước. Khi một task merge, Plexus tự nối nó với task đã xong gần nhất trong cùng Request từng sửa cùng file, bỏ qua file dùng chung như `styles.css`, `src/shared/types.ts`, test, tài liệu và lockfile. Việc nối chỉ dùng git, không gọi model. Lane đã hoàn tất hoặc Request đã đóng được thu gọn; bật **Show finished** để xem lại.

- Khi Coordinator tạo việc từ một phiên chat chưa chọn Request, Plexus tự tạo Request mới. Việc tiếp theo trong phiên đó dùng Request đang chọn; việc khác hẳn có thể bắt đầu Request mới.
- Gõ `#R3` trong tin nhắn để chỉ rõ Request, hoặc chọn Request ở ô **Yêu cầu** trong Chat. Có thể kéo task sang một lane Request khác trong Network để chuyển riêng task đó.
- Mỗi Request có **charter**: mục tiêu cuối (objective), chỉ dẫn (brief) và tiêu chí hoàn thành (done when). Bạn viết hoặc sửa nó bằng nút hình bia trên tiêu đề lane trong Network; nếu bạn chưa viết, Coordinator tự viết từ yêu cầu của bạn. Coordinator không sửa charter do bạn viết trừ khi bạn yêu cầu. Mọi agent trong Request đọc charter và danh sách task khác của Request để làm phần việc của mình đúng hướng.
- `continue_task` giữ Request của task gốc và nối hai task bằng `follows`. Coordinator có thể đóng Request khi việc kết thúc; làm tiếp một Request đã đóng sẽ mở lại nó.

### Nghiệm thu qua Chat

Khi các task của Request có charter đã kết thúc và có ít nhất một task hoàn thành, Chat sẽ báo bạn có thể kiểm tra Request. Gõ **“kiểm tra R3”** để bắt đầu. Evaluator kiểm tra từng tiêu chí trên bản đã merge. Nếu có tiêu chí trượt do lỗi có thể sửa, Plexus cho agent sửa một vòng rồi kiểm tra lại. Báo cáo trong Chat ghi bằng chứng, cách thử và các mục cần bạn kiểm tra.

Gõ **“duyệt R3”** để chấp nhận và đóng Request, hoặc **“trả lại R3”** kèm nhận xét. Khi bạn trả lại, agent nhận nguyên văn nhận xét, sửa rồi gửi kết quả kiểm tra mới. Mở lại Request để làm tiếp vẫn giữ lịch sử nghiệm thu.

Request cần từ hai task trở lên có **lead** lập kế hoạch từ charter, gắn từng task với tiêu chí `D1..Dn` và chỉ rõ file cần sửa. Sau mỗi lần merge khi còn việc, lead tiếp tục cuộc hội thoại cũ để kiểm tra hướng đi; lead chỉ sửa hoặc huỷ task chưa bắt đầu trong Request đó, thêm task, hoặc nhắn agent đang chạy. Nếu cần quyết định của bạn, Chat báo **escalated** và giữ các task còn lại chờ. Bạn trả lời qua Coordinator để tiếp tục. Lead không đổi charter hay duyệt Request; evaluator vẫn kiểm tra độc lập, pipeline dự án giữ nguyên.

Chi tiết dữ liệu và action dành cho người phát triển: [docs/readme_for_dev.md](docs/readme_for_dev.md).

## Token

Agent chạy với bộ tool tối giản và chỉ trả kết quả trong câu trả lời cuối. Plexus tự chạy typecheck và test sau mỗi task code, rồi chỉ gửi lại phần lỗi (Settings → Project → Verification). Coordinator đưa cho agent đúng đoạn code cần (`context`) thay vì cả cuộc chat. Gõ `/status` trong Chat để xem trạng thái mà không tốn token. Đo bằng `node src/cli/plexus.ts audit` và benchmark `node bench/run.ts` (xem đầu file đó). Chi tiết: `docs/11-token-and-time-waste-audit.md`.

## CLI

```bash
node src/cli/plexus.ts help
```

Các lệnh chính:

| Lệnh | Việc |
|---|---|
| `plexus account add claude --id claude-02` | Thêm account |
| `plexus account login claude-02` | Đăng nhập account |
| `plexus accounts` | Xem account và quota |
| `plexus project add <thư mục> --goal "..." --start` | Tạo và chạy project |
| `plexus tasks <project>` | Xem danh sách task |
| `plexus chat <project> "..."` | Nhắn cho Coordinator |
| `plexus watch <project>` | Theo dõi trực tiếp |
| `plexus audit [--since 2026-12-01]` | Kiểm toán token và thời gian của những gì Plexus đã chạy (không cần daemon) |
| `plexus pause` · `plexus stop` · `plexus resume` | Điều khiển project |

## Kiểm thử

```bash
npm test
```

Có 66 test, gồm:
- Bộ phân loại trạng thái quota của Claude và Codex.
- Chọn account.
- Một project chạy trọn vòng đời bằng agent giả lập (provider `mock`, không tốn quota), có bàn giao khi hết quota và review → sửa → merge.
- Dừng giữa chừng, khởi động lại daemon rồi chạy tiếp.
- Pipeline thích ứng: hỏi trước khi thiếu docs, một agent cho project nhỏ và cho yêu cầu từ Chat, fix sau review tiếp tục phiên của người viết.
- Tiết kiệm token: task `blocked` chờ thay vì retry, vòng gap tiếp tục phiên cũ và dừng hỏi khi không tiến triển, ghim account có fallback, Coordinator dùng tool `plexus` (MCP). Xem [docs/06-efficiency-and-coordinator-research.md](docs/06-efficiency-and-coordinator-research.md).

```bash
npm run typecheck
```

## Lưu ý an toàn

- Để tự chạy hoàn toàn, agent được chạy ở chế độ **không hỏi quyền**: `--dangerously-skip-permissions` cho Claude và `--dangerously-bypass-approvals-and-sandbox` cho Codex.
  - Mỗi task chỉ làm việc trong git worktree riêng.
  - Dù vậy, nên chạy daemon trong WSL2/Docker hoặc trên máy không chứa dữ liệu quan trọng.
- Skill cài từ bên ngoài được để **tắt** cho tới khi bạn xem hết file của nó (Skills → Review files).
- API chỉ nghe trên `127.0.0.1` và yêu cầu token, lưu tại `<PLEXUS_HOME>/api-token`.
- Dùng nhiều account để cộng dồn quota có thể vi phạm điều khoản của nhà cung cấp. Xem mục 10 trong tài liệu thiết kế.
