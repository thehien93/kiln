# Kiln

Kiln là engine TypeScript chạy coding agent (Claude Code, Codex) trên ticket theo một quy trình xác định: ticket vào, agent implement trong container cách ly, engine tự verify, checkpoint và push. Mọi quyết định về state, retry, risk và merge là code; LLM chỉ làm phần cần phán đoán.

> **Trạng thái:** tuần 1 (single agent harness). `kiln run`, `kiln pause`, `kiln resume` đã chạy được với agent giả trong container thật; kết quả nghiệm thu ở [`docs/acceptance/week-1.md`](docs/acceptance/week-1.md). Chưa chạy ticket thật nào (issue #19, #20).

## Tài liệu

| Tài liệu | Nội dung |
|---|---|
| [`docs/specs/2026-11-30-kiln-design.md`](docs/specs/2026-11-30-kiln-design.md) | Thiết kế (chuẩn). Spec và code lệch nhau thì báo, không tự chọn một bên |
| [`docs/setup.md`](docs/setup.md) | Cài đặt để chạy ticket thật: GitHub App, API key, repo sản phẩm, lần chạy đầu |
| [`docs/plans/week-1.md`](docs/plans/week-1.md) | Kế hoạch tuần 1: module, issue sở hữu, thứ tự làm |
| [`docs/spikes/2026-12-container.md`](docs/spikes/2026-12-container.md) | Kết quả đo đạc về container, mạng, sandbox |
| [`AGENTS.md`](AGENTS.md) | Quy ước cho người và agent làm việc trên repo này |
| [`kit/settings/README.md`](kit/settings/README.md) | Settings cho worker Claude Code trong container |

Công việc được theo dõi bằng issue, milestone theo tuần và GitHub Project "Kiln" (epic E1 đến E9, mỗi epic có sub-issue).

## Yêu cầu

- Node.js 24 trở lên. Không có bước build: Node chạy thẳng TypeScript bằng type stripping.
- pnpm 10 (phiên bản ghim trong `packageManager` của `package.json`).
- Docker (Docker Desktop hoặc OrbStack) cho test container và khi chạy agent.
- git.

## Bắt đầu

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test          # test nhanh, không cần Docker hay mạng
pnpm test:docker   # test *.docker.test.ts, cần Docker đang chạy
pnpm kiln --help
```

Kiểm `node --version` trước: phải từ 24 trở lên, kể cả khi bạn dùng công cụ quản lý phiên bản Node.

Test Docker chỉ tạo và xoá tài nguyên có nhãn `kiln.test=<id>` hoặc `kiln.slot=<id>`, nên chạy được trên máy có container của dự án khác.

## Cấu trúc

```
engine/src/
  main.ts, entry.ts   CLI `kiln`
  contract/           JSON Schema và loader cho project, task, plan, handoff, verify-result
  store/              SQLite: task, run, event (chỉ ghi thêm), trạng thái push theo ref
  git/                chạy git an toàn, engine.git và mirror.git, publish, mutex theo dự án
  workspace/          slot container: tạo, exec, kill, env tường minh, egress allowlist qua proxy
  transfer/           clone workspace ở một SHA, chuyển commit ra ngoài bằng bundle
  dossier/            Task Dossier, handoff, journal, progress.json
  context/            brief có ngân sách token, contract.md
  adapters/agent/     AgentRunner cho Claude Code và Codex: tham số, event, stall/timeout/budget
  guardrails/         glob bảo vệ, kiểm import, settings của worker
  publish/            push dùng chung, chặn sửa CI, quét secret trước push, token GitHub App
  verify/             verify trong container dùng một lần trên bản export sạch của head
  run/                vòng chạy của `kiln run`: pre-spawn, giới hạn, kill switch
  cli/                lệnh `run`, `pause`, `resume`
  checkpoint/         checkpoint commit, khôi phục file chỉ dẫn (H8a), crash handoff, phục hồi sau khi engine chết
engine/test/          test cấp repo và test kit
kit/                  bộ cài vào repo sản phẩm
  templates/          AGENTS.md, docs, project.yaml, Makefile, scripts/verify, quét secret
  skills/             skill `plan` và `execute`
  settings/           settings cho worker
  images/             image runner và verify
spec/                 JSON Schema của contract
docs/                 spec, kế hoạch, spike
```

## Nguyên tắc an toàn chính

- Agent chạy trong container riêng mỗi slot, mạng nội bộ, chỉ ra ngoài qua proxy có allowlist; không nhận secret của máy chủ.
- `.git` trong workspace coi là thù địch: engine tự dựng checkpoint commit trong git dir mới, agent không thể giả trailer `Kiln-Step`.
- Bộ chấm luôn lấy từ base branch, chạy trong container sạch; chỉ exit 0 kèm evidence hợp lệ mới là pass.
- Mọi thứ ra từ container, ticket hay agent đều là dữ liệu không tin cậy: kiểm schema và giới hạn kích thước.
- Process con chạy bằng mảng tham số và `env` tường minh, không qua shell.

## Đóng góp

Đọc [`AGENTS.md`](AGENTS.md) trước. Tóm tắt:

- Mỗi issue một branch `week-1/<issue>-<slug>` và một PR có `Closes #<issue>` kèm kết quả test.
- Merge khi CI xanh trên đúng head commit và một agent hoặc người khác (không phải người viết) chấp nhận, bằng `gh pr merge --squash --match-head-commit <sha>`.
- Package mới ngoài `yaml`, `ajv`, `typescript`, `@types/node` cần chủ repo duyệt.
- Không viết chuỗi giống key thật trong code hay test; dựng ở runtime.
