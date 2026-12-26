# Cài đặt Kiln để chạy ticket thật

Hướng dẫn này dành cho người vận hành. Nó gồm những việc chỉ chủ repo làm được (issue #19), lần chạy đầu tiên (issue #20) và việc người phải xác nhận cho vòng thử evaluator (issue #28).

**Repo Kiln là repo công khai (public).** Ai cũng đọc được mọi file, issue, PR, comment và lịch sử commit của nó, kể cả bản đã xoá. Vì vậy: **key và file `.pem` không bao giờ vào một file của repo, một issue, một PR, một comment hay một cuộc chat.** Key chỉ nằm ở hai nơi: file `.pem` trong `~/.config/kiln/` (ngoài mọi repo) và biến môi trường của cửa sổ terminal đang mở. Nếu lỡ dán một key ở đâu đó, coi nó đã lộ: huỷ nó ở trang của nhà cung cấp và tạo key mới, đừng chỉ xoá bài viết.

**Trạng thái:** `kiln install`, `kiln doctor` (PR #131) và `kiln start` (issue #155, xem `docs/start.md`) đã có trên main, cùng intake (#167), các cổng của reconciler (#168) và bước mở PR (#169). Kiln chưa chạy ticket thật nào: người vận hành còn phải làm #19 và #20. Kiln chỉ chạy được repo Node (mục 1); `kiln doctor`, `kiln run` và `kiln start` từ chối repo khác trước khi tốn tiền.

## Danh sách việc, theo thứ tự

Ước lượng chỉ ghi ở bước có số đo. Các bước làm trên trang GitHub hay trang của nhà cung cấp chưa có số đo nên để trống, đừng đoán.

| # | Việc | Ước lượng | Xong khi | Mục |
|---|---|---|---|---|
| 1 | Cài Node 24, pnpm 10, git, Docker; `pnpm install --frozen-lockfile` | `pnpm install` khoảng 2 giây khi cache nóng (đo trên máy dev) | `pnpm kiln --help` in danh sách lệnh | 0 |
| 2 | Chọn repo thử nghiệm: không dữ liệu khách hàng, không workflow nào đưa secret cho `kiln/*` | chưa đo | repo đã chọn | 1 |
| 3 | Đăng ký GitHub App với đúng 5 quyền, không có Workflows, tắt webhook | chưa đo | có App ID | 2 |
| 4 | Tạo private key, cất vào `~/.config/kiln/github-app.pem` | chưa đo | file có quyền `600` | 2 |
| 5 | Cài App vào đúng một repo thử nghiệm | chưa đo | có installation ID | 2 |
| 6 | Tạo API key riêng cho Kiln và đặt giới hạn chi tiêu | chưa đo | giới hạn hiện ở trang của nhà cung cấp | 3 |
| 7 | Đặt biến môi trường, chạy lệnh kiểm App | một lệnh, vài giây (cần mạng) | in `OK, het han: ...` | 4 |
| 8 | `kiln install` vào bản clone của repo thử nghiệm, sửa `.kiln/project.yaml`, thêm CI | `install` khoảng 2 giây | `scripts/verify` đạt trên máy | 5 |
| 9 | Commit vào nhánh base, rồi `kiln doctor --token-env ...` | `doctor` khoảng 2 giây khi không gọi GitHub; lần có token gọi thêm GitHub, chưa đo | `kiln doctor: ok` | 5 |
| 10 | Chạy 5 đến 10 task thật (issue #20) | chưa đo; lần đầu build hai image Docker, giới hạn 20 phút mỗi image | ít nhất 5/10 task có branch verify pass | 6 |
| 11 | Xác nhận nhãn của bộ thử evaluator và chạy nó với key thật (issue #28) | chưa đo | xem PR của issue #28 | 7 |

Việc 3 đến 7 là issue #19. Cần làm xong #19 trước #20 và #28.

## 0. Chuẩn bị máy

- Node.js 24 trở lên (`node --version`), pnpm 10, git.
- Docker đang chạy (Docker Desktop hoặc OrbStack).
- Bản clone của repo Kiln, đã cài package:

  ```sh
  pnpm install --frozen-lockfile
  pnpm kiln --help
  ```

Lệnh thứ hai in ra danh sách lệnh là máy đã sẵn sàng: `run`, `pause`, `resume`, `install`, `doctor`.

## 1. Chọn repo thử nghiệm

- **Repo phải là dự án Node, có `package.json` ở thư mục gốc của nhánh base.** Hôm nay Kiln chạy được:
  - repo Node dùng pnpm hoặc npm;
  - một ứng dụng web chạy được bằng một lệnh (`commands.start`) và có lệnh kiểm tra sống (`commands.healthcheck`), vì evaluator chấm ứng dụng đang chạy;
  - một job CI (mặc định tên `ci/test`).

  Hôm nay Kiln **không** chạy được: repo Python, PHP, Ruby; công cụ dòng lệnh; thư viện (không có ứng dụng để chạy và chấm). Ba image (`runner`, `verify`, `eval`) chỉ có Node, pnpm/npm và make, và dự án không tự chọn được image. Monorepo: kiểm tra chỉ cần `package.json` ở gốc (kèm `pnpm-workspace.yaml` nếu dùng pnpm); chỉ có `package.json` trong thư mục con thì bị từ chối. Kiln chưa được thử trên monorepo thật. `kiln doctor` báo lỗi `repo_unsupported` cho repo không có `package.json` ở gốc nhánh base, `kiln run` và `kiln start` từ chối cùng một câu, trước khi tạo gì hay gọi model. Hỗ trợ stack khác là việc sau này (issue #212).
- Repo không chứa dữ liệu khách hàng.
- Không workflow nào của repo đưa secret cho nhánh `kiln/*`. Kiln push code do agent viết lên các nhánh đó, nên workflow `push` hay `pull_request` sẽ chạy code chưa ai kiểm. Loại `kiln/**` khỏi các workflow dùng secret, hoặc đặt secret trong một environment có người duyệt nếu gói GitHub của bạn có tính năng đó cho repo này. `kiln doctor` kiểm điều này ở mục 5 (mã `ci_secret_on_kiln`).
- Repo cần một workflow có job tên `ci/test` (hoặc đổi `required_checks` trong `.kiln/project.yaml` cho khớp tên job của bạn), xem mục 5.

## 2. Tạo GitHub App

GitHub App là tài khoản riêng của Kiln trên GitHub. Kiln không dùng tài khoản hay token của bạn, vì ba lý do:

- GitHub không cho tác giả tự approve PR của mình. PR mở bằng tài khoản của bạn thì bạn không approve được.
- App chỉ vào được repo bạn chọn, với ít quyền. Token của nó hết hạn sau 1 giờ, và agent không bao giờ thấy token.
- Kiln phân biệt được thao tác của nó với thao tác của người.

### Đăng ký App

1. Trên GitHub: ảnh đại diện > **Settings** > **Developer settings** > **GitHub Apps** > **New GitHub App**.
2. **GitHub App name**: một tên chưa ai dùng trên GitHub, tối đa 34 ký tự. **Homepage URL**: địa chỉ repo là được.
3. Ở phần webhook, bỏ chọn **Active**. Kiln không dùng webhook.
4. Ở **Permissions**, phần quyền của repository, chọn đúng các quyền sau (spec §7.2):

   | Quyền | Mức | Dùng cho |
   |---|---|---|
   | Contents | Read & write | push nhánh `kiln/*`, đọc file cấu hình |
   | Pull requests | Read & write | mở và cập nhật PR |
   | Checks | Read-only | đọc kết quả CI (`kiln doctor` thử đọc check-runs) |
   | Commit statuses | Read-only | đọc trạng thái CI |
   | Issues | Read & write | tracker GitHub Issues (issue #30): đọc ticket, đổi label, comment, đóng ticket |

   Quyền Metadata (Read-only) GitHub tự thêm, không cần chọn. Tracker dùng nó để hỏi quyền của một người trên repo (`GET /repos/{owner}/{repo}/collaborators/{username}/permission`, quyền yêu cầu: Metadata, read; xem https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps#repository-permissions-for-metadata), nên App không cần thêm quyền nào khác cho việc này.

   **Không cấp quyền Workflows.** Kiln không được sửa CI, và code của Kiln từ chối yêu cầu token có quyền này. Tên quyền trong GitHub là **Commit statuses**, không phải "Statuses".

   Ba điều cần biết về quyền Issues:
   - `kiln start` xin hai token riêng cho mỗi lần cần, mỗi token chỉ có quyền nhỏ nhất (`engine/src/start/tokens.ts`). Token của tracker chỉ có **Issues (Read & write)**: đọc ticket, đổi label, comment, đóng ticket; việc hỏi quyền của một người dùng chỉ cần Metadata (Read-only), GitHub tự thêm vào mọi token. Token để push nhánh và mở PR có bốn quyền đầu (Contents, Pull requests, Checks, Commit statuses) và không có Issues. Không token nào giữ cả năm quyền. Vì App phải được cấp đủ năm quyền, đăng ký Issues ngay từ đầu để sau này không phải duyệt lại.
   - Nếu bạn chưa dùng tracker GitHub Issues thì bỏ dòng Issues; mọi thứ khác chạy như cũ.
   - Thiếu một quyền mà Kiln xin thì GitHub từ chối cấp token (`TOKEN_MALFORMED ... unexpected status 422`, xem bảng ở mục 4).
5. **Where can this GitHub App be installed?**: chọn **Only on this account**.
6. **Create GitHub App**, rồi ghi lại **App ID** (một con số, không phải Client ID).

### Tạo private key

1. Trang của App > **Credentials** > **Key pairs** > **New key**. Trình duyệt tải về một file `.pem`.
2. Chuyển file ra ngoài mọi repo và chỉ cho tài khoản của bạn đọc:

   ```sh
   mkdir -p ~/.config/kiln && chmod 700 ~/.config/kiln
   mv ~/Downloads/<tên-file>.pem ~/.config/kiln/github-app.pem
   chmod 600 ~/.config/kiln/github-app.pem
   ```

Key không tự hết hạn. Nếu nghi bị lộ: tạo key mới, đổi file, rồi **Delete** key cũ ở cùng trang.

### Cài App vào repo

1. Trang của App > **Install App** > **Install** cạnh tài khoản của bạn.
2. Chọn **Only select repositories**, rồi chọn đúng repo thử nghiệm. Đừng chọn **All repositories**: `kiln doctor` báo lỗi `token_repo_scope` nếu App với tới nhiều hơn một repo.
3. Lấy **installation ID**: ảnh đại diện > **Settings** > **Applications** > **Installed GitHub Apps** > **Configure**. ID là con số ở cuối địa chỉ trang đó. Tài liệu của GitHub không mô tả địa chỉ này; lệnh kiểm ở mục 4 cho biết số có đúng không.

Nếu sau này bạn thêm quyền cho App, quyền mới chỉ có hiệu lực sau khi bạn duyệt nó cho lần cài này.

## 3. Tạo API key của model

Tạo một key riêng cho Kiln và đặt giới hạn chi tiêu ở trang quản trị của nhà cung cấp. Cần key nào là do `agents.implement.runtime` trong `.kiln/project.yaml`:

| `runtime` | Biến môi trường | Cần thêm |
|---|---|---|
| `claude` | `ANTHROPIC_API_KEY` | Không |
| `codex` | `OPENAI_API_KEY` | `--codex-pricing <file>`, xem mục 6 |

Mọi task đều phải qua evaluator trước khi thành PR, nên `agents.evaluate` là bắt buộc. Evaluator chạy bằng `claude`, vì vậy **luôn cần `ANTHROPIC_API_KEY`**, kể cả khi `agents.implement` dùng `codex` (khi đó cần cả `OPENAI_API_KEY`). Ví dụ trong `.kiln/project.yaml`:

```yaml
agents:
  implement: { runtime: codex, model: gpt-5.1-codex }
  evaluate:  { runtime: claude, model: claude-opus-4-5 }   # khác model của implement (và của plan nếu có)
```

Cũng cần `commands.start` và `commands.healthcheck`: evaluator chấm một ứng dụng đang chạy. `kiln run` từ chối ngay từ đầu, trước mọi lệnh gọi tốn tiền, nếu thiếu `agents.evaluate`, model trùng với implement hoặc plan, thiếu key, hoặc thiếu hai lệnh trên; `kiln doctor` báo cùng các lỗi đó (`evaluator_missing`, `evaluator_same_model`, `evaluator_key_missing`, `evaluator_runtime`, `evaluator_app_missing`).

Nếu sau khi chấm Kiln không dọn hết được tài nguyên docker của slot, slot bị cách ly: Kiln ghi một file trong `$KILN_HOME/quarantine/`, in một dòng ra stderr và không dùng lại slot. Xoá tài nguyên theo nhãn `kiln.slot`, rồi xoá file đó.

## 4. Khai báo cho Kiln

| Biến | Giá trị |
|---|---|
| `KILN_GITHUB_APP_ID` | App ID |
| `KILN_GITHUB_INSTALLATION_ID` | Installation ID |
| `KILN_GITHUB_APP_KEY_FILE` | Đường dẫn tới file `.pem`, không phải nội dung của nó |
| `KILN_GITHUB_APP_LOGIN` | Login của App, dạng `<slug>[bot]` (chỉ `kiln start` cần; xem dưới) |
| `ANTHROPIC_API_KEY` (luôn cần, cho evaluator) và `OPENAI_API_KEY` (khi `implement` dùng `codex`) | Key của model |
| `KILN_HOME` (tuỳ chọn) | Nơi Kiln giữ dữ liệu, mặc định `~/.kiln` |

**`KILN_GITHUB_APP_LOGIN` là gì.** Mọi bình luận, lần đóng ticket và PR do Kiln làm trên GitHub đều mang tên của App: `<slug>[bot]`. `kiln start` dùng tên đó để phân biệt việc của chính nó với việc của người khác, nên sai tên thì engine đọc bình luận của chính mình như của người lạ. `<slug>` là tên App viết thường, bỏ dấu cách, nối bằng dấu gạch ngang; App có tên "My Kiln App" thì slug là `my-kiln-app`.

Cách tìm: trang của App (Settings > Developer settings > GitHub Apps > **Edit** cạnh App) có ô **Public link** dạng `https://github.com/apps/<slug>`; phần cuối của địa chỉ đó là slug. Thêm `[bot]` vào sau. Ví dụ:

```sh
export KILN_GITHUB_APP_LOGIN='my-kiln-app[bot]'
```

Dấu nháy đơn là bắt buộc, vì `[bot]` có ký tự mà shell hiểu là mẫu tên file. `kiln start` từ chối chạy khi biến thiếu hoặc không đúng dạng. `kiln doctor` cũng kiểm khi `KILN_GITHUB_APP_ID` đã được đặt: `app_login_missing` (chưa đặt), `app_login_shape` (sai dạng), `app_login_mismatch` (slug không có App nào, hoặc App đó có ID khác `KILN_GITHUB_APP_ID`, tức khác App đã cấp token). Token cài đặt không cho biết tên App, nên `doctor` hỏi GitHub về App có slug đó (`GET /apps/<slug>`, công khai) và so ID.

Cách nhập key mà không để lại trong lịch sử shell (dán key rồi Enter; màn hình không hiện gì):

```sh
read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
export KILN_GITHUB_APP_ID=<số> KILN_GITHUB_INSTALLATION_ID=<số>
export KILN_GITHUB_APP_KEY_FILE="$HOME/.config/kiln/github-app.pem"
```

Với `runtime: codex` (mặc định của template), đặt thêm `OPENAI_API_KEY` bằng cách tương tự. Các biến này chỉ có trong cửa sổ terminal đang mở.

**Không bao giờ** đưa key hay nội dung file `.pem` vào chat, issue, commit hay `.kiln/project.yaml`.

Kiểm App và lấy token cho `kiln doctor`. Lệnh này xin một token từ GitHub. Token không hiện ra màn hình: nó vào biến `KILN_DOCTOR_TOKEN` của cửa sổ này, hết hạn sau 1 giờ. Chạy ở thư mục gốc của repo Kiln, thay `OWNER/REPO` bằng repo thử nghiệm:

```sh
KILN_DOCTOR_TOKEN="$(node --input-type=module -e '
import { readFileSync } from "node:fs";
import { createTokenProvider } from "./engine/src/publish/index.ts";
try {
  const [appId, installationId, keyFile] = ["KILN_GITHUB_APP_ID", "KILN_GITHUB_INSTALLATION_ID", "KILN_GITHUB_APP_KEY_FILE"].map((n) => {
    if (!process.env[n]) throw new Error("chua dat bien " + n);
    return process.env[n];
  });
  const p = createTokenProvider({ appId, installationId, privateKey: readFileSync(keyFile, "utf8"), repository: process.argv[1] ?? "", clock: () => new Date() });
  const t = await p.getToken();
  console.error("OK, het han:", t.expiresAt.toISOString());
  console.log(t.token);
} catch (x) {
  console.error(x.code ?? "LOI", x.message);
  process.exitCode = 1;
}
' OWNER/REPO)" && export KILN_DOCTOR_TOKEN
```

| Kết quả | Nghĩa là |
|---|---|
| `OK, het han: ...` | App, key, installation ID và quyền đều đúng; `KILN_DOCTOR_TOKEN` đã có |
| `LOI chua dat bien ...` | Biến đó chưa được export trong terminal này |
| `ENOENT` | Sai đường dẫn tới file `.pem` |
| `TOKEN_CONFIG` | Một ID không phải là số, `OWNER/REPO` sai dạng, hoặc file không phải private key RSA |
| `TOKEN_NOT_FOUND` hoặc `TOKEN_UNAUTHORIZED` | App ID, installation ID hoặc key sai (hoặc đồng hồ máy lệch). GitHub trả cả hai mã cho cùng một lỗi tuỳ giá trị sai, nên đừng suy ra giá trị nào sai từ mã; kiểm lại cả ba |
| `TOKEN_FORBIDDEN` | GitHub từ chối, ví dụ App bị tạm ngưng |
| `TOKEN_MALFORMED ... unexpected status 422` | App thiếu quyền ở mục 2, hoặc chưa được cài vào repo này |
| `TOKEN_NETWORK`, `TOKEN_TIMEOUT`, `TOKEN_SERVER`, `RATE_LIMITED` | Lỗi mạng hoặc lỗi phía GitHub; thử lại sau |

Bước cuối của việc kiểm, `kiln doctor`, cần `.kiln/project.yaml` của repo thử nghiệm, nên nó nằm ở cuối mục 5.

## 5. Chuẩn bị repo sản phẩm

1. Cài kit vào bản clone của repo (đã `git init` hoặc đã clone), ở gốc repo Kiln:

   ```sh
   pnpm kiln install /path/to/product-repo --id my-project --remote github.com/<owner>/<repo> --base main
   ```

   `install` sao chép nội dung của `kit/templates/` (kể cả thư mục `.kiln/`), **không bao giờ ghi đè** file đã có, rồi chạy `doctor` ngay. Nó điền `id`, `repo.remote`, `repo.base_branch` và `repo.path` (đường dẫn của thư mục đó) vào `.kiln/project.yaml`, nhưng chỉ khi file đó chưa có: chạy lần hai với tham số khác thì file giữ nguyên và lệnh in `kept .kiln/project.yaml`. Nếu repo đã có `AGENTS.md`, `CLAUDE.md` hay `Makefile` thì chúng được giữ nguyên; gộp tay phần của Kiln vào.

   Trên repo trống, kết quả như sau (đã chạy; dòng `not proved:` in thêm bảy dòng, xem dưới):

   ```text
   kiln install: 29 created, 0 kept (not overwritten)
   error placeholder_left: project.yaml still has a REPLACE placeholder (id, repo or model)
   warn token_missing: no token was given, so the token checks were not run
   error check_no_workflow: required check ci/test: no workflow job has this name (its `name:`, else its id), so it would stay pending
   kiln doctor: errors found
   ```

   Mã thoát là 1 vì còn lỗi: việc này bình thường ở bước này. Sửa tới khi hết lỗi ở bước 4.
2. Sửa `.kiln/project.yaml`: thay mọi chỗ còn ghi `REPLACE` (`id`, `repo.remote` nếu chưa đưa vào lệnh, và model trong `agents`), cùng các lệnh nếu dự án khác template. `implement` và `evaluate` phải khác model.
3. Điền lệnh kiểm của dự án vào `.kiln/checks.json` (xem `docs/runbooks/verify.md` vừa được copy vào repo), và thay mọi chỗ còn ghi `REPLACE`.
4. Thêm workflow CI có một job tên đúng với `required_checks` (mặc định `ci/test`). `doctor` kiểm ba điều, mỗi điều có mã lỗi riêng:
   - job có tên đó và workflow chạy khi `push` hoặc `pull_request`: không thì `check_no_workflow` hay `check_no_trigger`;
   - workflow không lọc `push`/`pull_request` bằng `branches` hay `paths` (đã chạy: `check_filtered`; muốn bỏ qua việc thì dùng `if:` ở job);
   - không workflow nào chạy được trên `kiln/*` mà dùng `secrets.*` ngoài environment (`ci_secret_on_kiln`).
5. Chạy `scripts/verify` trên máy tới khi nó đạt, rồi **commit và push vào nhánh base**. Kiln đọc cấu hình từ commit của nhánh base, không đọc file chưa commit.
6. Chạy `doctor` với token của mục 4 (token hết hạn sau 1 giờ; hết hạn thì lặp lệnh ở mục 4):

   ```sh
   pnpm kiln doctor /path/to/product-repo --token-env KILN_DOCTOR_TOKEN
   ```

   Cần dòng `kiln doctor: ok` và mã thoát 0. Chỉ truyền **tên** biến sau `--token-env`, không bao giờ giá trị token. `doctor` đọc `.kiln/project.yaml` trên máy. Có token thì nó đọc các workflow từ commit đầu của nhánh base **trên GitHub** (nên bước 5 phải push trước), và hỏi GitHub token có phải của App không, có đúng một repo không, có đọc được check-runs trên nhánh base không. Không có token thì nó đọc workflow trong thư mục trên máy.

   | Mã | Nghĩa là |
   |---|---|
   | `placeholder_left`, `contract_invalid`, `remote_invalid` | `.kiln/project.yaml` chưa đúng |
   | `required_checks_empty` (warn) | `workspace.required_checks` rỗng: merge queue không chờ check nào |
   | `token_missing` (error) | thiếu `--token-env`, hoặc biến rỗng hay chưa export |
   | `token_not_installation`, `token_is_user` | đây là PAT hay token của người, không phải token của App |
   | `token_rejected` | GitHub từ chối token (401); lấy token mới |
   | `token_repo_scope` | App cài vào nhiều hơn một repo |
   | `checks_unreadable`, `base_unreadable` | token không đọc được check-runs hay nhánh base: kiểm quyền Checks và tên nhánh |
   | `github_unreachable`, `workflows_unreadable` | GitHub không trả lời dùng được; thử lại |
   | `check_no_workflow`, `check_not_provable`, `check_no_trigger`, `check_filtered`, `workflow_unparsable` | workflow không khớp `required_checks` (xem bước 4) |
   | `ci_secret_on_kiln` | một workflow nhận secret trên `kiln/*` |
   | `protection_mismatch` (warn), `protection_unverified` (info) | `required_checks` khác với branch protection, hoặc token không đọc được branch protection. Thứ hai không phải lỗi: App không có quyền Administration và Kiln không xin quyền đó |

   Cuối mỗi lần chạy, `doctor` in các dòng `not proved:`: những điều nó **không** kiểm (ví dụ job dùng `environment:` có người duyệt hay không). Đọc chúng, đừng coi `ok` là đã kiểm hết.

## 6. Chạy task đầu tiên

Viết `task.yaml`. `task_id` bắt đầu bằng `id` trong `project.yaml` rồi tới `#`:

```yaml
task_id: my-project#1
type: bugfix
title: Fix RSVP encoding
objective: Emoji names must survive the RSVP insert.
acceptance_criteria:
  - Emoji guest names are stored intact
verification:
  required: [V1, V2]
readiness: ready
```

Bật Docker, rồi chạy ở gốc repo Kiln:

```sh
pnpm kiln run /path/to/task.yaml --repo /path/to/product-repo --base main
```

- Lần chạy đầu, Kiln tự build hai image Docker (`kiln-runner` và `kiln-verify`). Việc này cần mạng và có thể mất nhiều phút (giới hạn 20 phút mỗi image), nên đừng tưởng nó bị treo.
- `--repo` nên là bản clone trên máy: bước lấy code hiện không dùng token của App, nên không đọc được URL của repo private. Nhớ pull nhánh base trước. Nhánh `main` phải có ít nhất một commit: repo trống cho `git fetch failed ... couldn't find remote ref refs/heads/main`.
- Container của agent chỉ ra ngoài tới API của model và `registry.npmjs.org`. Cần thêm nơi khác thì dùng `--allow host:port`.
- Với Codex, `--codex-pricing` là file JSON có `inputPerMTok`, `cachedInputPerMTok`, `outputPerMTok` (USD cho một triệu token). Thiếu nó Kiln từ chối chạy, vì không tính được chi phí.
- Remote nằm trên GitHub thì cần ba biến `KILN_GITHUB_APP_ID`, `KILN_GITHUB_APP_KEY_FILE`, `KILN_GITHUB_INSTALLATION_ID` của mục 4; thiếu thì lệnh dừng và nêu tên chúng.

Kết quả là nhánh `kiln/<task>` trên GitHub. Kiln chưa tự mở PR (issue #33).

| Mã thoát | Nghĩa là |
|---|---|
| 0 | Xong |
| 1 | Lỗi, xem thông báo |
| 2 | Sai tham số |
| 3 | Đang tạm dừng |
| 4 | Bị chặn, cần người xem |

Dừng lượt agent kế tiếp: `pnpm kiln pause`. Chạy tiếp: `pnpm kiln resume`.

Tiêu chí của issue #20: ít nhất 5 trong 10 task tạo được branch có verify pass mà không phải nhắc thêm. Test với agent giả không thay thế được bước này. Các mục spike cần API key cũng được kiểm ở lần này và ghi vào tài liệu spike.

## 7. Bộ thử evaluator (issue #28)

Bộ thử gồm 5 thay đổi gài lỗi và 5 thay đổi sạch, kèm file nhãn. Nhãn do một agent đề xuất; **chưa có nhãn nào đã được người xác nhận**. Việc của bạn: đọc từng thay đổi, xác nhận hay sửa nhãn, rồi chạy script với key thật. Chi tiết nằm trong PR của issue #28.

## Nguồn

Các bước trên GitHub theo tài liệu của GitHub, đọc ngày 2026-12-20: [đăng ký App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [private key](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps), [cài App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app), [đổi quyền](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration). Quyền và lý do: spec §7.2. Đầu ra của `kiln install` và `kiln doctor` ở trên là đầu ra thật của lệnh trên main ngày 2026-12-24.
