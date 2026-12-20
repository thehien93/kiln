# Cài đặt Kiln để chạy ticket thật

Hướng dẫn này dành cho người vận hành. Nó gồm những việc chỉ chủ repo làm được (issue #19) và lần chạy đầu tiên (issue #20).

**Trạng thái:** `kiln install` và `kiln doctor` chưa có (issue #34), nên các bước dưới đây làm tay. Kiln chưa chạy ticket thật nào.

## 0. Chuẩn bị máy

- Node.js 24 trở lên (`node --version`), pnpm 10, git.
- Docker đang chạy (Docker Desktop hoặc OrbStack).
- Bản clone của repo Kiln, đã cài package:

  ```sh
  pnpm install --frozen-lockfile
  pnpm kiln --help
  ```

Lệnh thứ hai in ra danh sách lệnh là máy đã sẵn sàng.

## 1. Chọn repo thử nghiệm

- Repo không chứa dữ liệu khách hàng.
- Không workflow nào của repo đưa secret cho nhánh `kiln/*`. Kiln push code do agent viết lên các nhánh đó, nên workflow `push` hay `pull_request` sẽ chạy code chưa ai kiểm. Loại `kiln/**` khỏi các workflow dùng secret, hoặc đặt secret trong một environment có người duyệt nếu gói GitHub của bạn có tính năng đó cho repo này.

## 2. Tạo GitHub App

GitHub App là tài khoản riêng của Kiln trên GitHub. Kiln không dùng tài khoản hay token của bạn, vì ba lý do:

- GitHub không cho tác giả tự approve PR của mình. PR mở bằng tài khoản của bạn thì bạn không approve được.
- App chỉ vào được repo bạn chọn, với ít quyền. Token của nó hết hạn sau 1 giờ, và agent không bao giờ thấy token.
- Kiln phân biệt được thao tác của nó với thao tác của người.

### Đăng ký App

1. Trên GitHub: ảnh đại diện > **Settings** > **Developer settings** > **GitHub Apps** > **New GitHub App**.
2. **GitHub App name**: một tên chưa ai dùng trên GitHub, tối đa 34 ký tự. **Homepage URL**: địa chỉ repo là được.
3. Ở phần webhook, bỏ chọn **Active**. Kiln không dùng webhook.
4. Ở **Permissions**, phần quyền của repository, chọn đúng các quyền sau:

   | Quyền | Mức |
   |---|---|
   | Contents | Read & write |
   | Pull requests | Read & write |
   | Checks | Read-only |
   | Commit statuses | Read-only |

   **Không cấp quyền Workflows.** Kiln không được sửa CI. Thiếu một trong bốn quyền trên thì GitHub từ chối cấp token.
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
2. Chọn **Only select repositories**, rồi chọn đúng repo thử nghiệm. Đừng chọn **All repositories**.
3. Lấy **installation ID**: ảnh đại diện > **Settings** > **Applications** > **Installed GitHub Apps** > **Configure**. ID là con số ở cuối địa chỉ trang đó. Tài liệu của GitHub không mô tả địa chỉ này; lệnh kiểm ở mục 4 cho biết số có đúng không.

Nếu sau này bạn thêm quyền cho App, quyền mới chỉ có hiệu lực sau khi bạn duyệt nó cho lần cài này.

## 3. Tạo API key của model

Tạo một key riêng cho Kiln và đặt giới hạn chi tiêu ở trang quản trị của nhà cung cấp. Cần key nào là do `agents.implement.runtime` trong `.kiln/project.yaml`:

| `runtime` | Biến môi trường | Cần thêm |
|---|---|---|
| `claude` | `ANTHROPIC_API_KEY` | Không |
| `codex` | `OPENAI_API_KEY` | `--codex-pricing <file>`, xem mục 6 |

## 4. Khai báo cho Kiln

| Biến | Giá trị |
|---|---|
| `KILN_GITHUB_APP_ID` | App ID |
| `KILN_GITHUB_INSTALLATION_ID` | Installation ID |
| `KILN_GITHUB_APP_KEY_FILE` | Đường dẫn tới file `.pem`, không phải nội dung của nó |
| `ANTHROPIC_API_KEY` hoặc `OPENAI_API_KEY` | Key của model |
| `KILN_HOME` (tuỳ chọn) | Nơi Kiln giữ dữ liệu, mặc định `~/.kiln` |

Cách nhập key mà không để lại trong lịch sử shell (dán key rồi Enter; màn hình không hiện gì):

```sh
read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY
export KILN_GITHUB_APP_ID=<số> KILN_GITHUB_INSTALLATION_ID=<số>
export KILN_GITHUB_APP_KEY_FILE="$HOME/.config/kiln/github-app.pem"
```

Với `runtime: codex` (mặc định của template), thay `ANTHROPIC_API_KEY` bằng `OPENAI_API_KEY`. Các biến này chỉ có trong cửa sổ terminal đang mở.

**Không bao giờ** đưa key hay nội dung file `.pem` vào chat, issue, commit hay `.kiln/project.yaml`.

Kiểm App trước khi chạy. Lệnh này xin một token và không in nó ra. Chạy ở thư mục gốc của repo Kiln, thay `OWNER/REPO`:

```sh
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { createTokenProvider } from "./engine/src/publish/index.ts";
try {
  const [appId, installationId, keyFile] = ["KILN_GITHUB_APP_ID", "KILN_GITHUB_INSTALLATION_ID", "KILN_GITHUB_APP_KEY_FILE"].map((n) => {
    if (!process.env[n]) throw new Error("chua dat bien " + n);
    return process.env[n];
  });
  const p = createTokenProvider({ appId, installationId, privateKey: readFileSync(keyFile, "utf8"), repository: process.argv[1] ?? "", clock: () => new Date() });
  console.log("OK, het han:", (await p.getToken()).expiresAt.toISOString());
} catch (x) {
  console.error(x.code ?? "LOI", x.message);
  process.exitCode = 1;
}
' OWNER/REPO
```

| Kết quả | Nghĩa là |
|---|---|
| `OK, het han: ...` | App, key, installation ID và quyền đều đúng |
| `LOI chua dat bien ...` | Biến đó chưa được export trong terminal này |
| `ENOENT` | Sai đường dẫn tới file `.pem` |
| `TOKEN_CONFIG` | Một ID không phải là số, `OWNER/REPO` sai dạng, hoặc file không phải private key RSA |
| `TOKEN_NOT_FOUND` | Sai installation ID, App ID hoặc key |
| `TOKEN_UNAUTHORIZED` | Sai App ID hoặc key, hoặc đồng hồ máy lệch |
| `TOKEN_FORBIDDEN` | GitHub từ chối, ví dụ App bị tạm ngưng |
| `TOKEN_MALFORMED ... unexpected status 422` | App thiếu quyền ở mục 2, hoặc chưa được cài vào repo này |
| `TOKEN_NETWORK`, `TOKEN_TIMEOUT`, `TOKEN_SERVER`, `RATE_LIMITED` | Lỗi mạng hoặc lỗi phía GitHub; thử lại sau |

## 5. Chuẩn bị repo sản phẩm

1. Copy nội dung của `kit/templates/` (kể cả thư mục ẩn `.kiln/`) vào gốc repo sản phẩm. Nếu repo đã có `AGENTS.md`, `CLAUDE.md` hay `Makefile` thì gộp tay, đừng ghi đè.
2. Sửa `.kiln/project.yaml`: `id`, `repo.path` (bản clone trên máy), `repo.remote` (dạng `github.com/<owner>/<repo>`), `repo.base_branch`, các lệnh, và model trong `agents`. `implement` và `evaluate` phải khác model.
3. Điền lệnh kiểm của dự án vào `.kiln/checks.json` (xem `docs/runbooks/verify.md` vừa copy vào), và thay mọi chỗ còn ghi `REPLACE`.
4. Chạy `scripts/verify` trên máy tới khi nó đạt, rồi commit vào nhánh base. Kiln đọc cấu hình từ commit của nhánh base, không đọc file chưa commit.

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
- `--repo` nên là bản clone trên máy: bước lấy code hiện không dùng token của App, nên không đọc được URL của repo private. Nhớ pull nhánh base trước.
- Container của agent chỉ ra ngoài tới API của model và `registry.npmjs.org`. Cần thêm nơi khác thì dùng `--allow host:port`.
- Với Codex, `--codex-pricing` là file JSON có `inputPerMTok`, `cachedInputPerMTok`, `outputPerMTok` (USD cho một triệu token). Thiếu nó Kiln từ chối chạy, vì không tính được chi phí.

Kết quả là nhánh `kiln/<task>` trên GitHub. Kiln chưa tự mở PR (issue #33).

| Mã thoát | Nghĩa là |
|---|---|
| 0 | Xong |
| 1 | Lỗi, xem thông báo |
| 2 | Sai tham số |
| 3 | Đang tạm dừng |
| 4 | Bị chặn, cần người xem |

Dừng lượt agent kế tiếp: `pnpm kiln pause`. Chạy tiếp: `pnpm kiln resume`.

## Nguồn

Các bước trên GitHub theo tài liệu của GitHub, đọc ngày 2026-12-20: [đăng ký App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app), [private key](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps), [cài App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app), [đổi quyền](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration). Quyền và lý do: spec §7.2.
