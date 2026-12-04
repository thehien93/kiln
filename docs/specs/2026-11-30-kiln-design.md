# Kiln — Design Spec

> Status: Draft v1 · 2026-11-30
> Kiln là một repo quản lý **quy trình phát triển tự động bằng agent** (harness engineering + agent orchestration), áp dụng cho nhiều dự án. Ticket vào → agent tự implement → tự verify → tự review chéo → merge theo risk policy → tự rút bài học và cải tiến harness.

---

## 0. Mục tiêu, phi mục tiêu, nguyên tắc

### Mục tiêu
1. **Tin vào process, không review từng PR.** Con người chuyển từ "review trước merge" sang "thiết kế harness + lấy mẫu sau merge + xử lý ngoại lệ".
2. **Một control plane cho nhiều dự án.** Mỗi dự án chỉ khai báo một contract (`.kiln/project.yaml`); tracker, lệnh verify, risk path là cấu hình theo dự án.
3. **Không mất context** khi session đứt, agent crash, nhiều agent nối tiếp nhau trên một task.
4. **Tự cải thiện 2 cấp**: bài học cấp dự án → cấp toàn cục (kit dùng chung).
5. **Engine có thể thay thế**: contract và kit là tài sản; engine chỉ đọc contract.

### Phi mục tiêu (v1)
- Không Kubernetes, không cloud worker pool, không Postgres/Redis, không dashboard web phức tạp.
- Không tự deploy production. Không thay đổi spec nghiệp vụ.
- Không thay Claude Code/Codex runtime — Kiln điều khiển chúng qua CLI headless.

### Nguyên tắc thiết kế (rút từ OpenAI, Anthropic, Lauren Tan, Symphony)
| # | Nguyên tắc | Nguồn |
|---|---|---|
| P1 | **Deterministic ở control plane, LLM chỉ ở chỗ cần phán đoán.** State, risk tier, merge, retry là code. | Symphony, Lauren ("deterministic → CLI") |
| P2 | **Agent không thấy thì không tồn tại.** Mọi kiến thức/tiến độ phải nằm trong file versioned hoặc store của engine, không nằm trong hội thoại. | OpenAI, Anthropic |
| P3 | **Verification là điều kiện tiên quyết.** Không có verify tự động thì không có loop. | Lauren, Anthropic |
| P4 | **Người làm ≠ người chấm.** Evaluator tách biệt, khác model nếu có thể, không đọc lời tự khen của generator. | Anthropic (GAN), noodle quality |
| P5 | **Luật thành code, không thành chữ.** Lesson → lint/test/script > skill > note. | OpenAI, brainmaxxing |
| P6 | **Ratchet:** hệ thống tự động chỉ được *siết* guardrail, không được *nới*. | Thiết kế Kiln |
| P7 | **Fresh session + handoff có cấu trúc > compaction.** | Anthropic (context reset) |
| P8 | **Mỗi thành phần harness là một giả định về điểm yếu của model** → định kỳ ablation khi đổi model. | Anthropic |
| P9 | **Đơn giản trước, thêm khi có bằng chứng.** | Anthropic, brainmaxxing "subtract before you add" |
| P10 | **Bộ chấm luôn lấy từ base branch.** Thứ dùng để phán xét agent (contract, verify, lint config, risk globs) không bao giờ đọc từ branch agent vừa sửa. | Review v1 |

### Hai loại harness
| Loại | Trách nhiệm | Kiln làm gì |
|---|---|---|
| Agent Runtime Harness | model, tool calls, context window, session, permission | **Không viết lại** — dùng Claude Code `-p` và `codex exec` |
| Software Engineering Harness | môi trường, kiến thức, công cụ, kiểm chứng phần mềm | **Trọng tâm đầu tư** — kit + contract mỗi dự án |

### Ánh xạ 7 layer harness → spec
| Layer | Agent cần… | Kiln |
|---|---|---|
| 01 Task Specification | biết cần làm gì | §3 Task Contract + readiness gate |
| 02 Knowledge & Context | hiểu hệ thống, nghiệp vụ | §2.1 AGENTS.md (mục lục) + `docs/` progressive disclosure + brief §5.3 |
| 03 Execution Environment | môi trường để chạy | §2 `commands` (nhận `PORT`/`DATABASE_URL`) + Workspace Manager §4.1 |
| 04 Tools & Skills | công cụ + quy trình | `kit/skills` runtime-agnostic. **Agent không cầm tool tác động ra ngoài** (tạo PR, đổi ticket) — engine làm |
| 05 Verification | biết đúng/sai | V1–V5 `scripts/verify` (§2) + V6 Evaluate (§6.3) |
| 06 Guardrails & Policy | không vượt phạm vi | §7 + ratchet §7.3 + P10 |
| 07 Persistence & Feedback | không mất tiến độ, hệ thống tự cải tiến | §5 Handoff + §8 Learning 2 cấp |

---

## 1. Kiến trúc tổng thể

```
                         ┌──────────────────────── HUMAN ────────────────────────┐
                         │ viết ticket/AC · duyệt ratchet PR · lấy mẫu sau merge  │
                         │ xử lý BLOCKED · chỉnh trust dial · kill switch         │
                         └───────────────▲───────────────────────┬───────────────┘
                                         │ escalation / report   │ policy, mode
┌────────────────────────────────────────┴───────────────────────▼────────────────────────────┐
│ KILN REPO (control plane, 1 cho mọi dự án)                                                    │
│                                                                                               │
│  ┌──────────── OUTER LOOP: engine/ (TypeScript, deterministic) ───────────────────────────┐  │
│  │ Tracker adapters → Intake/Normalizer → Scheduler (deps, concurrency, lease)            │  │
│  │ → Workspace Manager (worktree + port + db) → Stage Runner → Result Processor          │  │
│  │ → Risk Classifier → Merge Queue → Reconciler (retry, stall, PR sync) · Act. wrappers│  │
│  │ State: SQLite (tasks, runs, events, artifacts, handoffs)   Kill switch · Circuit breaker│  │
│  └───────────────────────────────┬────────────────────────────────▲───────────────────────┘  │
│                                  │ brief (context packet)         │ handoff + verdict         │
│  ┌───────────── INNER LOOP (1 task, trong workspace cô lập) ──────┴───────────────────────┐  │
│  │ Orient → Plan/Contract → Implement ⇄ Verify (scripts) → Evaluate (model khác) → Finalize│  │
│  │ agents: Claude Code `-p` / Codex `exec`  ·  skills từ kit/  ·  sandbox + allowlist      │  │
│  └────────────────────────────────────────────────────────────────────────────────────────┘  │
│                                                                                               │
│  kit/ (skills, templates, lint scaffolds, install)   lessons/ (toàn cục)   spec/ (schemas)   │
└───────────────────────────────────────────┬───────────────────────────────────────────────────┘
                                            │ kiln install / kiln sync
             ┌──────────────────────────────┼──────────────────────────────┐
     ┌───────▼────────┐             ┌───────▼────────┐             ┌───────▼────────┐
     │ Product repo A │             │ Product repo B │             │ Product repo C │
     │ .kiln/project  │             │ .kiln/project  │             │ .kiln/project  │
     │ AGENTS.md docs │             │ AGENTS.md docs │             │ AGENTS.md docs │
     │ scripts/verify │             │ scripts/verify │             │ scripts/verify │
     │ brain/ (lesson)│             │ brain/         │             │ brain/         │
     └────────────────┘             └────────────────┘             └────────────────┘
```

**Ba lớp, ba câu hỏi:**
| Lớp | Câu hỏi | Bản chất |
|---|---|---|
| Contract + Kit | Dự án này chạy, kiểm, rủi ro thế nào? | Dữ liệu khai báo — tài sản lâu dài |
| Outer loop | Task nào chạy, ở đâu, khi nào, kết quả đi đâu? | Distributed job processing — code deterministic |
| Inner loop | Một agent làm đúng một task thế nào? | Feedback loop — LLM + verify scripts |

**Nguồn sự thật (single source of truth) — không bao giờ chồng chéo:**
| Thông tin | Nguồn sự thật | Ghi chú |
|---|---|---|
| Code | Git (branch của task) | Commit checkpoint là trạng thái code |
| Trạng thái thực thi (stage, attempt, lease) | SQLite của engine | Agent **không** được tự đổi |
| Trạng thái nghiệp vụ (ticket) | Tracker của dự án | Engine sync 2 chiều qua adapter |
| Trạng thái PR/merge | GitHub | Reconciler đọc lại, không tin cache |
| Tường thuật/ý định (handoff) | Handoff store | Chỉ là *gợi ý*, luôn bị kiểm chứng lại bằng git + verify |

---

## 2. Project Contract (`.kiln/project.yaml`)

File duy nhất mỗi dự án phải có. Engine validate bằng JSON Schema (`spec/project.schema.json`) khi đăng ký và mỗi lần chạy.

```yaml
kiln: 1
id: wedding-invite
repo: { path: ~/code/wedding-invite, remote: github.com/me/wedding-invite, base_branch: main }

tracker:                         # dynamic theo dự án — chọn adapter
  kind: github                   # github | backlog | linear | todos-md | <custom>
  query: { labels: ["kiln:ready"] }
  states: { claimed: "kiln:running", review: "kiln:review", done: closed, blocked: "kiln:blocked" }
  secret_ref: env:GH_TOKEN_KILN  # tham chiếu, không chứa secret

commands:                        # chuẩn hoá, mọi dự án cùng "giao diện"
  setup: make -f Makefile setup                    # = setup_install rồi setup_generate
  setup_install: make -f Makefile setup-install    # chỉ cài dependency (§7.4)
  setup_generate: make -f Makefile setup-generate  # codegen + migration (§7.4)
  start: make -f Makefile start              # có thể nhận PORT, DATABASE_URL từ workspace manager
  healthcheck: make -f Makefile healthcheck  # kiểm app đang chạy: chỉ được gọi SAU `start`, không bao giờ ở PREPARING
  verify: scripts/verify         # PHẢI trả exit code + ghi $KILN_EVIDENCE_DIR/verify.json (ngoài repo)
  stop: make -f Makefile stop   # luôn có `-f Makefile`: GNU Make ưu tiên `GNUmakefile`/`makefile`, PR có thể thêm file đó để thay mọi target

# Mọi lệnh trong `commands` (kể cả khi merge queue/evaluator chạy) đều do engine chạy trong
# môi trường sạch credential giống agent (§7.2) — code của PR được thực thi qua test.

workspace:
  ports: { app: 3000 }           # engine cấp offset theo slot: 3000+slot*10
  required_checks: [ci/test, ci/lint]  # nguồn sự thật cho §4.6 bước 6(iv): engine chờ đúng các check này trên head SHA; doctor đối chiếu với branch protection nếu có, và TỪ CHỐI check có workflow lọc theo paths/paths-ignore/branches (check không bao giờ được tạo → pending mãi) — dùng `if:` ở job (báo skipped)
  writable_paths: [test-results/, coverage/, .next/, node_modules/.cache/, node_modules/.prisma/]  # chỉ các path này ghi được khi verify/start (§7.4); phải gồm mọi output codegen (vd. prisma generate) — kiln install kiểm
  dependency_paths: [node_modules/]   # do setup cài từ lockfile; bỏ qua khi kiểm toàn vẹn guardrail (§7.4)
  services: [postgres]           # engine tạo db riêng mỗi workspace

agents:                          # model phải ghi rõ (không "default") để engine assert P4
  implement: { runtime: codex,  model: <codex-model-id> }
  evaluate:  { runtime: claude, model: <claude-model-id> }   # engine BLOCK nếu trùng (runtime, model) với implement
  plan:      { runtime: codex,  model: <codex-model-id> }    # planner ≠ evaluator để evaluator không chấm contract của chính model mình

risk:                            # tính từ diff, KHÔNG từ agent tự khai
  high:   ["db/migrations/**", "**/auth/**", "package.json", "pnpm-lock.yaml", ".github/**", "infra/**"]
  medium: ["src/api/**"]
  max_low_diff_lines: 300        # diff lớn hơn → nâng 1 bậc

limits: { max_attempts: 3, max_runs: 20, max_infra_retries: 5, stage_timeout_min: 60, run_budget_usd: 3, task_budget_usd: 40, max_concurrency: 3, max_merge_laps: 5, setup_infra_retries: 5 }

trust:                           # trust dial theo loại task (xem §6.4)
  default: supervised
  by_type: { test-only: auto, dep-patch: supervised }

knowledge: { index: AGENTS.md }  # progressive disclosure entrypoint
```

**Lệnh `scripts/verify`** (template trong `kit/templates/verify`) chạy theo tầng, dừng sớm khi fail, ghi `$KILN_EVIDENCE_DIR/verify.json` (thư mục **ngoài** repo do engine cấp, nên output verify không bao giờ lẫn vào commit):
```
V1 static      lint, typecheck, format check
V2 arch        dependency rules / arch tests (dependency-cruiser, deptrac…)
V3 functional  unit + integration
V4 behavioral  e2e (Playwright) theo acceptance criteria của task
V5 non-func    perf/security/bundle — chỉ khi task khai báo
```
V6 (independent evaluation) do engine chạy ở stage Evaluate, không nằm trong script.

**Toàn vẹn của bộ chấm (P10):** engine đọc `.kiln/project.yaml`, `guardrail-paths`, `scripts/verify` và mọi config lint/arch/test **từ base branch** (`git show <base>:<path>`), **không overlay tại chỗ**: engine dựng trong `engine.git` một **cây chấm (grader tree)** = cây của head cần chấm, trong đó mọi path khớp guardrail glob được thay bằng đúng bản ở base (file base có thì đặt lại, file base không có thì **xoá** — kể cả file config mới mà branch thêm), còn manifest thì ghép theo field (§7.3), commit thành ref tạm `refs/heads/kiln-grade/<task>/<sha>`, publish sang `mirror.git` (refspec publish §7.4 gồm `kiln-grade/*`); verify bản base chạy trong **container chấm dùng một lần** với checkout riêng của ref đó, guardrail path mount read-only (§7.4). Workspace của implementer không bao giờ bị sửa, nên không có gì lọt vào checkpoint. Hệ quả: `kit/guardrail-paths` phải phủ rộng mọi tên file config của công cụ chấm (vd. `jest.config.*`, `.eslintrc*`, `eslint.config.*`, `tsconfig*.json`, `playwright.config.*`) — file nằm ngoài glob thì theo định nghĩa không phải bộ chấm. Nếu task chạm guardrail path, engine chạy verify bằng **cả hai** phiên bản (base và branch) và ghi cả hai kết quả vào evidence. **Cả hai phải pass** thì mới qua VERIFYING (và mới được merge, kể cả ở merge queue): bản base pass chứng minh code không qua mặt bộ chấm cũ; bản branch pass chứng minh sau khi merge, base mới không bị đỏ (vd. luật lint chặt hơn mà code hiện có vi phạm). Bản nào fail cũng tính là verify fail. Bộ chấm của branch chỉ được dùng để **chặn thêm**, không bao giờ để cho qua.

### 2.1 Cấu trúc repo sản phẩm (sau `kiln install`)
```
project/
├── AGENTS.md              # ≤100 dòng, mục lục — file GỐC (Codex đọc trực tiếp)
├── CLAUDE.md              # 1 dòng: @AGENTS.md (một bộ kiến thức cho cả Claude và Codex)
├── ARCHITECTURE.md
├── docs/
│   ├── index.md
│   ├── architecture/      # system-design, dependency-map, data-flow
│   ├── domain/            # mỗi nghiệp vụ một file
│   ├── conventions/       # php, typescript, database…
│   ├── decisions/         # ADR — quyết định của người
│   └── runbooks/          # local-setup, testing, troubleshooting
├── brain/lessons/         # bài học agent rút ra (reflect ghi qua PR, meditate dọn)
├── .kiln/
│   ├── project.yaml       # contract với Kiln
│   └── skills/            # override skill của kit (tuỳ chọn, là guardrail path)
├── .claude/settings.json  # cho dùng tương tác; là guardrail path. Worker KHÔNG nạp nó (xem §10: --setting-sources/--bare)
├── Makefile               # setup/start/healthcheck/test/verify/stop — nhận PORT, DATABASE_URL
├── scripts/verify         # một lệnh V1–V5, ghi $KILN_EVIDENCE_DIR/verify.json
├── tests/  e2e/           # e2e Playwright theo acceptance criteria
└── src/
```
- Tuần 1 chỉ bắt buộc: `AGENTS.md`, `ARCHITECTURE.md`, `docs/runbooks/testing.md`, `.kiln/project.yaml`, `Makefile`, `scripts/verify`. Phần `docs/` còn lại bổ sung khi agent sai vì thiếu kiến thức (vòng feedback §8).
- Chống tài liệu mục: V1 có check `docs-lint` — link hỏng, file `docs/` không có trong `index.md`, `AGENTS.md` > 100 dòng.
- Skill/agent không đặt riêng trong `.claude/` vì Codex không đọc; skill gốc ở `kit/skills`, override ở `.kiln/skills`.

---

## 3. Task Contract

Intake chuẩn hoá mọi ticket (bất kể tracker) thành `task.yaml`, **bất biến** sau khi claim (agent không sửa được; sửa = task mới/phiên bản mới do con người).

```yaml
task_id: wedding-invite#142
type: bugfix                     # feature | bugfix | test-only | dep-patch | refactor | docs | chore
title: RSVP form không lưu khi khách nhập emoji
objective: ...
acceptance_criteria:             # Gherkin hoặc bullet có thể kiểm chứng
  - Given ... When ... Then ...
constraints: [no schema change, no unrelated refactor]
verification: { required: [V1, V2, V3, V4] }
depends_on: [wedding-invite#140]
source: { tracker: github, url: ..., fetched_at: ... }
readiness: ready                 # ready | needs-clarification (do Intake chấm)
```

**Intake readiness gate (deterministic + 1 lần LLM):** ticket mà AC yêu cầu sửa file khớp `AGENT_INSTRUCTION_GLOBS` (§7.3; gồm cả `.mcp.json`) → `needs-clarification` kèm ghi chú "việc này do người làm" (agent không commit được các file đó, H8a). Ngoài ra: thiếu AC kiểm chứng được, AC mâu thuẫn, hoặc ticket gắn label/keyword thuộc vùng rủi ro cao (auth, migration, payment…) mà không có label cho phép → `needs-clarification`, comment câu hỏi lên tracker, không chạy. (Chưa có diff nên không thể dùng `risk.high` glob ở bước này.) *Spec mờ là nguyên nhân số 1 làm agent sai — chặn ở cửa rẻ hơn sửa ở cuối.*

**Phụ thuộc:** `depends_on` (tham chiếu `task_id`, gộp mọi version `@vN`) thoả khi **có ít nhất một merge SHA** của bất kỳ version nào mà **cả SHA đó lẫn mọi SHA trong `built_on` của nó đều chưa bị revert**. Event `merged` và `reverted` gắn với merge SHA cụ thể; event `merged` ghi thêm `built_on` = các merge SHA của version cũ hơn cùng `task_id` đang có hiệu lực (chưa bị revert) trên base lúc merge — vì merge của v2 khi đó chỉ chứa phần chênh so với v1. Ví dụ: v1 merge (a1) → v2 rebase rồi merge (a2, `built_on`=[a1]) → revert a1 ⇒ hết thoả. Ngược lại v1 merge rồi bị revert *trước* khi v2 merge ⇒ a1 không vào `built_on`; nhưng rebase v2 lên base đó có thể **làm mất phần của v1** (revert xoá phần v1, rebase bỏ các commit v1 đã có trên base), nên không được giả định a2 chứa đủ tính năng. **Quy tắc kiểm lại AC:** nếu bất kỳ version cũ hơn cùng `task_id` đã từng được merge (còn hiệu lực hay đã revert), merge queue **bắt buộc** chạy lại VERIFYING → EVALUATING đầy đủ (mọi tiêu chí nghiệm thu) trên **đúng SHA sau rebase** trước khi merge, trừ khi đã có lượt kiểm lại AC được `accept` sau event `merged`/`reverted` mới nhất của các version cũ, với **cùng patch-id** của diff `base..head` như head sắp merge (§4.6 bước 5); event `merged` ghi `ac_verified_patch_id` = patch-id đó. Merge do engine chỉ làm thoả `depends_on` khi patch-id của merge commit (so với parent) trùng `ac_verified_patch_id`; merge tay do người làm thì người chịu trách nhiệm (vẫn thoả). Event `merged` (kèm merge SHA) được ghi bởi merge queue, hoặc bởi Reconciler PR-sync khi PR của task được merge ngoài engine **ở bất kỳ state nào** (kể cả BLOCKED/RUNNING hay v1 đã bị CANCELLED do supersede). Không xét state hiện tại, nên prerequisite ở `MERGED`, `LEARNING` hay `DONE` đều thoả. v1 không cần DAG scheduler: task có phụ thuộc chưa thoả thì bỏ qua ở tick này.

**Prerequisite bị revert** (một event `reverted` mới làm `depends_on` chuyển từ thoả sang hết thoả theo quy tắc trên, bất kể state của task kia): dependent chưa được claim (`INTAKE`, `NEEDS_CLARIFICATION`, `QUEUED`) → giữ nguyên state, hết thoả, chờ tiếp **và** comment lên ticket của dependent + signal `deps-unsatisfiable` (người sửa `depends_on` sang ticket làm lại). Tương tự khi prerequisite vào state terminal mà không có merge nào còn hiệu lực (REVERTED, hoặc CANCELLED chưa từng merge): mọi dependent, ở bất kỳ state nào, nhận comment + signal ngay; dependent đang chạy (PREPARING → MERGE_QUEUED, AWAIT_HUMAN) → `BLOCKED` (spec) kèm comment lên tracker; dependent đã merge → engine **không tự revert**, chỉ phát signal + comment để người quyết định.

**Ticket bị sửa trước lần claim đầu tiên** (chưa có event `claimed`, nên chưa có branch): cập nhật `task.yaml` trong **cùng version** và chạy lại readiness gate — không tạo v2.

**Ticket bị sửa sau khi claim:** `task.yaml` vẫn bất biến. Reconciler phát hiện ticket đổi nội dung (hash chỉ tính trên nội dung do người viết: tiêu đề, mô tả, AC, `depends_on` — **không** gồm label/state/comment do engine ghi) → hủy run hiện tại → `CANCELLED` → re-intake thành phiên bản mới (`task_id@v2`). **Quy tắc version:** v2 có branch và khoá idempotency riêng `kiln/<task_id>-v2`, tạo **từ** branch v1 (giữ code đã làm); dossier v1 được giữ và v2 tham chiếu làm lịch sử. **Khi huỷ v1 mà PR v1 còn mở** (ở bất kỳ state nào, kể cả BLOCKED hay đang chạy lại sau request-changes): engine rút v1 khỏi merge queue, **đóng PR v1** với comment trỏ sang v2, để người không merge nhầm bản cũ. Ngay trước mỗi lần engine merge, merge queue kiểm tra lại (§4.6): task **vẫn ở `MERGE_QUEUED`**, là version mới nhất, hash ticket chưa đổi, và `depends_on` **vẫn thoả**; sai thì bỏ merge (ticket đổi → xử lý như ticket bị sửa; deps hết thoả → BLOCKED như dòng tương ứng ở §4.2). Mỗi event `merged` ghi cả `pr_head_sha` (head của PR lúc merge). Nếu người mở lại và merge tay PR v1, Reconciler ghi event `merged` cho v1 (kèm cờ `superseded`; state v1 vẫn CANCELLED, nhưng event này làm thoả `depends_on`), comment lên ticket; v2 đi tiếp và tới merge queue thì rebase lên base mới (đã chứa v1) bằng `git rebase --onto <base> <pr_head_sha của v1>` khi `pr_head_sha` của v1 còn là tổ tiên của head v2 (ngược lại `git rebase <base>` thường, §4.6 bước 3) — chỉ áp các commit riêng của v2, vì squash merge của v1 có patch-id khác các checkpoint commit của v1 nên `git rebase <base>` thường sẽ conflict (đã tái hiện); conflict thật thì theo dòng conflict §4.4.

---

## 4. Outer Loop — Engine

### 4.1 Thành phần
| Component | Trách nhiệm | Deterministic? |
|---|---|---|
| Tracker Adapter | `list_ready`, `get`, `transition`, `comment`, `link_pr` — interface chung, mỗi tracker một adapter (**v1: chỉ 1 adapter** theo dự án thử nghiệm) | Có |
| Intake | Normalize → Task Contract; readiness gate | Có + 1 LLM call chấm readiness |
| Scheduler | bỏ qua task có `depends_on` chưa thoả (§3), priority, concurrency per project + global, atomic claim + lease | Có |
| Workspace Manager | workspace = **clone riêng trong container runner của slot** (§7.4; tài liệu gọi là "worktree"); **slot** (concurrency + port + DB) chỉ giữ khi task ở PREPARING/RUNNING/VERIFYING/EVALUATING, hoặc MERGE_QUEUED sau khi xin lại được slot (§4.6), hoặc LEARNING trong lúc chạy `reflect` (slot mới, §8.2); nhả khi rời các state đó; workspace tạo mới khi xin slot và xoá khi nhả slot; branch + dossier giữ đến terminal (§7.4) | Có |
| Stage Runner | Dựng brief (§5.3), spawn agent CLI headless với sandbox/allowlist/budget, thu handoff | Có (spawn LLM) |
| Result Processor | Parse handoff + verdict + `verify.json`, phân loại lỗi, quyết định stage kế | Có |
| Risk Classifier | Tính tier từ diff paths + kích thước + type | Có |
| Merge Queue | Merge tuần tự từng PR: rebase → verify lại → merge/hoặc chờ người | Có |
| Reconciler | Mỗi tick: so desired vs actual — lease hết hạn, stall, PR đã merge/đóng tay, ticket bị huỷ | Có |
| Action wrappers | Mọi hành động ra ngoài (push, PR, merge, comment) chỉ đi qua các hàm của engine, mỗi hàm tự kiểm policy (v1 không tách component Policy Gate riêng) | Có |

### 4.2 State machine của task
```
           ┌──────────── needs-clarification ◄──── INTAKE
           │ (người trả lời → re-intake)            │ ready
           ▼                                         ▼
        QUEUED ──claim(lease)──► PREPARING ──► RUNNING[stage] ──► EVALUATING
           ▲                        │ setup fail      │  ▲             │
           │                        ▼                 │  │ findings    │ accept
           │                     BLOCKED ◄────────────┘  └─────────────┤
           │ retry(backoff)         ▲  attempts≥max / budget / policy  ▼
           └──── FAILED_RETRYABLE ──┘                              PR_OPEN
                                                                      │ risk tier × trust mode
                                              ┌───────────────────────┼─────────────────────┐
                                              ▼                       ▼                     ▼
                                         AWAIT_HUMAN            MERGE_QUEUED           (high → AWAIT_HUMAN)
                                              │ approve               │ rebase+verify pass
                                              └──────────────► MERGED ──► LEARNING ──► DONE
                                                                 │ revert phát hiện sau
                                                                 └──► REVERTED (tín hiệu học + metric)
```
Quy tắc:
- Chỉ **engine** chuyển state. Agent chỉ trả handoff/verdict; engine quyết định.
- `DONE` chỉ khi GitHub xác nhận merged (Reconciler), không tin agent.
- Mọi transition ghi vào bảng `events` (audit, append-only).

**Bảng transition đầy đủ** (counter: `attempts` = vòng logic, `runs` = số lần spawn agent, `infra` = retry hạ tầng). **`runs` được reserve trước mỗi lần spawn**: engine kiểm tra `runs + 1 ≤ max_runs`, ghi `runs+1` vào SQLite, rồi mới spawn — với mọi vai (planner, implementer, evaluator, rebase, `oops`) và mọi cách kết thúc (`done`, `partial`, `replan`, `reject`, crash). Riêng `reflect` (sau merge) không tính vào `runs`: tối đa 1 lần spawn mỗi task, giới hạn bằng `run_budget_usd`. Vì vậy cột Counter dưới đây chỉ ghi `attempts`/`infra`:
| Từ | Sự kiện | Đến | Counter |
|---|---|---|---|
| INTAKE | readiness ok | QUEUED | — |
| INTAKE | readiness fail | NEEDS_CLARIFICATION (comment tracker) | — |
| INTAKE / NEEDS_CLARIFICATION / QUEUED, **chưa claim lần nào** (không có event `claimed`) | ticket được cập nhật | INTAKE (**cùng version**, cập nhật `task.yaml`, chạy lại readiness; chưa có branch nên không tạo v2) | — |
| QUEUED | claim thành công (deps thoả, §3) | PREPARING | — |
| PREPARING | `setup` ok (không chạy `healthcheck`: app chưa `start`) | `resume_stage=verify` → VERIFYING; `resume_stage` khác → RUNNING[`resume_stage`] nếu có, ngược lại RUNNING[plan] (hoặc [implement] nếu type bỏ Plan) | — |
| RUNNING[implement] (trước spawn, §7.4 quy tắc 2b) | `setup` fail được phân loại **do agent** (§4.4 "Setup fail") | **vẫn spawn chính run này** (bỏ qua 2b, làm tiếp 2c–2f) với log `setup` làm findings để agent sửa; không chạy lại quy tắc 2 cho run đó | attempts+1 (một lần) |
| PREPARING | setup fail được phân loại **infra** (§4.4) | backoff → PREPARING | infra+1 |
| RUNNING[implement] (trước spawn, §7.4 quy tắc 2b) | `setup` fail được phân loại **infra** (§4.4) | backoff → chạy lại quy tắc 2b | infra+1 |
| RUNNING[implement] (trước spawn) hoặc PREPARING | `setup` fail được phân loại **env** (§4.4) | chạy `oops` 1 lần; fail lại → BLOCKED | — |
| PREPARING | setup fail được phân loại **do agent** (§4.4; bất kể `resume_stage`) | như dòng "setup fail trước spawn": spawn RUNNING[implement] với log `setup` | attempts+1 |
| RUNNING[plan] | evaluator đồng ý contract | RUNNING[implement] | — |
| RUNNING[plan] | evaluator phản đối contract | RUNNING[plan] (planner sửa 1 lần); lần 2 vẫn phản đối → BLOCKED (spec) | — |
| RUNNING[implement] | handoff `replan` (bước trong contract không khả thi) | RUNNING[plan] (contract mới phải được evaluator duyệt lại) | attempts+1 |
| RUNNING[implement] | handoff `partial` (hết K bước) | RUNNING[implement] (run mới) | — nếu run có thêm ≥ 1 bước **done** trong `progress.json` (§5.5); không có bước done mới → attempts+1 |
| RUNNING[implement] | handoff `done` | VERIFYING | — |
| RUNNING[*] | handoff `blocked` | BLOCKED | — |
| RUNNING[*] | crash/stall/timeout | RUNNING[*] (crash handoff; run rebase làm lại từ đầu, §5.5) | infra+1 |
| RUNNING[rebase] | handoff `done`, engine `rebase --continue` xong và rebase đã hoàn tất (§5.5) | VERIFYING | — |
| RUNNING[rebase] | handoff `done`, engine `rebase --continue` gặp conflict ở commit **kế tiếp** | RUNNING[rebase] (run mới, cùng workspace, chỉ giải conflict mới) | — (có tiến triển: mỗi lần qua ít nhất một commit) |
| RUNNING[rebase] | handoff `partial`/`replan`, hoặc `done` mà file vẫn còn conflict marker, hoặc rebase xong mà thiếu commit (§5.5), hoặc agent đã đổi HEAD/trạng thái rebase (§5.5) | RUNNING[rebase] làm lại từ đầu (§5.5) | attempts+1 |
| PREPARING / VERIFYING / EVALUATING | lỗi hạ tầng: không tạo được container/checkout, container chết trước khi có exit code của `verify`, evaluator crash/stall/timeout hoặc verdict không qua schema, engine khởi động lại giữa chừng | **cùng state**, làm lại từ đầu bằng container mới (backoff §4.3) — không bao giờ coi là `fail`/`reject` | infra+1 (spawn lại evaluator vẫn reserve một run) |
| MERGE_QUEUED | lỗi hạ tầng như trên, hoặc engine khởi động lại giữa lap (merge API đã thành công thì PR-sync ghi MERGED trước) | MERGE_QUEUED (làm lại từ đầu lap) | infra+1, không tính lap |
| VERIFYING / MERGE_QUEUED | `verify` chạy quá `stage_timeout_min` (test của PR có thể treo) | như verify fail: RUNNING[implement] với finding "timeout" | attempts+1 |
| EVALUATING | app không khởi động được (`setup-generate`/`start`/`healthcheck` fail, §7.4) | phân loại theo §4.4 "Setup fail": do agent → RUNNING[implement] với log; infra → EVALUATING; env → như dòng env ở trên | do agent: attempts+1; infra: infra+1 |
| VERIFYING | pass | EVALUATING | — |
| VERIFYING | fail | RUNNING[implement] | attempts+1 |
| EVALUATING | accept | PR_OPEN | — |
| EVALUATING | reject | RUNNING[implement] | attempts+1 |
| EVALUATING | SHA/worktree bị evaluator thay đổi | BLOCKED (policy) | — |
| bất kỳ đang chạy **trước MERGED** (trừ lúc đang phân loại setup fail §4.4) | attempts ≥ max_attempts · reserve run mới sẽ vượt max_runs · infra ≥ max_infra_retries · budget hết | BLOCKED | — |
| bất kỳ đang chạy **trước MERGED** | policy/security violation | BLOCKED (không retry) | — |
| PR_OPEN | tier × mode cho phép auto | MERGE_QUEUED | — |
| PR_OPEN | cần người | AWAIT_HUMAN (chuyển PR từ draft sang ready for review) | — |
| AWAIT_HUMAN | **trạng thái review cho phép** (§4.6 "Trạng thái review") | MERGE_QUEUED | — |
| mọi state không-terminal có PR mở (AWAIT_HUMAN, PR_OPEN, BLOCKED, QUEUED/RUNNING sau request-changes…) | người merge trực tiếp trên GitHub (Reconciler PR-sync phát hiện) | MERGED (dừng run nếu đang chạy, nhả slot; ghi event `merged`) | — |
| AWAIT_HUMAN / PR_OPEN / MERGE_QUEUED | người **có quyền write trở lên** (§4.6 "Trạng thái review") "request changes"/comment yêu cầu sửa — comment của người khác không được đưa cho agent (ở MERGE_QUEUED: đặt cờ abort cho lượt merge) | engine ghi id các review/comment này là **đã tiếp nhận** (và trả lời trên PR "đang xử lý"), → QUEUED (`resume_stage=implement`, comment làm findings) → claim slot → PREPARING → RUNNING[implement] | **attempts reset về 0** (chu kỳ mới), runs vẫn cộng dồn |
| mọi state không-terminal có PR mở | người đóng PR không merge (PR do chính engine đóng khi huỷ thì bỏ qua) | CANCELLED (dừng run nếu đang chạy) | — |
| MERGE_QUEUED | rebase sạch + verify pass + không cần evaluate lại (§4.6 bước 5) + head PR cập nhật & required checks pass + kiểm tra cuối ok + merge API ok | MERGED | — |
| MERGE_QUEUED | rebase sạch + verify pass + **cần evaluate lại** (§4.6 bước 5 b/c) | cập nhật head PR (§4.6 bước 6) → EVALUATING (giữ slot) | merge_laps+1 |
| MERGE_QUEUED | kiểm tra cuối: trạng thái review **không cho phép** (§4.6) — có người đang chặn (review đã tiếp nhận, agent đã sửa), hoặc cần approve mà approve hợp lệ không còn (bị dismiss, người approve mất quyền, head đổi) | AWAIT_HUMAN (comment đúng trường hợp: "đã sửa ở <sha>" / "nhờ approve tại <sha>"), không tính lap | — |
| MERGE_QUEUED | merge API 405 và GraphQL `reviewDecision` của PR là `REVIEW_REQUIRED` hoặc `CHANGES_REQUESTED` (405 vì review chỉ xảy ra khi branch protection bật, lúc đó trường này có giá trị; 405 khác → dòng lap) — **chờ review bắt buộc** (ghi snapshot review, §4.6) (vd. CODEOWNERS cho guardrail path) | AWAIT_HUMAN (không tính lap) | — |
| MERGE_QUEUED | base đi tiếp · required checks quá thời gian · merge API 409/422 · 405 không thuộc dòng chờ review | MERGE_QUEUED (lap mới, §4.6) | merge_laps+1; vượt `max_merge_laps` → BLOCKED |
| MERGE_QUEUED | rebase sạch + verify fail, hoặc required checks fail trên head mới | RUNNING[implement] | attempts+1 |
| mọi state không-terminal **trước MERGED** có branch/PR | head của branch task trên GitHub ≠ SHA engine push lần cuối (người push tay; Reconciler hoặc lease fail phát hiện) | BLOCKED (comment: branch do Kiln quản lý, hãy dùng request changes). "resume" = chấp nhận head của người: fetch vào `engine.git` như dữ liệu không tin cậy, **đặt SHA kỳ vọng của branch (`last_pushed_sha`) = head của người**, **huỷ mọi head/verdict đã accept trước đó**, → `resume_stage=verify` → VERIFYING → EVALUATING. Dòng này **ưu tiên** hơn dòng "BLOCKED → resume" chung (kể cả khi bị chặn lúc MERGE_QUEUED) | — |
| MERGE_QUEUED | conflict | RUNNING[rebase] → sau đó **bắt buộc** VERIFYING → EVALUATING lại | attempts+1 |
| MERGED | — | LEARNING (chờ slot riêng, §8.2) | — |
| LEARNING | `reflect` kết thúc, **kể cả** crash/stall/timeout/hết budget/không dựng được slot/vi phạm policy | DONE (không thành công → bỏ output của run, ghi signal; vi phạm policy/security vẫn cảnh báo người). **Không bao giờ** BLOCKED: code đã merge | — |
| MERGED / LEARNING / DONE | phát hiện revert của merge SHA của chính nó **hoặc** một SHA trong `built_on` của nó (§3, §8.1) | REVERTED (terminal; dừng reflect nếu đang chạy; ghi event `reverted`; signal + hạ trust; nếu cần làm lại → ticket mới) | — |
| CANCELLED có event `merged` (v1 bị supersede nhưng được merge tay) | phát hiện revert như trên | giữ CANCELLED, chỉ ghi event `reverted` (để `depends_on` hết thoả) | — |
| BLOCKED | người trả lời bằng comment + chọn "resume" | stage bị chặn thuộc merge queue (vd. vượt `max_merge_laps`) → PR_OPEN (quyết định merge lại theo §4.5), `merge_laps` reset; ngược lại QUEUED (`resume_stage` = stage bị chặn) → claim slot → PREPARING → stage đó; **attempts/infra/merge_laps reset**, budget nạp lại 1 lần | `max_runs` được cộng thêm 50% (một lần mỗi resume) |
| BLOCKED | người sửa nội dung ticket | CANCELLED (v1) → INTAKE `task_id@v2` (qua readiness gate; branch `kiln/<task_id>-v2` từ branch v1) → QUEUED → … → RUNNING[plan] | counters của v2 bắt đầu từ 0 |
| BLOCKED | người chọn "abandon" | CANCELLED | — |
| mọi state không-terminal **trừ MERGED, LEARNING** (kể cả BLOCKED) | ticket bị huỷ — sự kiện đóng **không có trong bản ghi thao tác của engine** (§7.2) (hoặc đóng với lý do `not_planned`); việc engine tự đóng ticket khi merge (`done: closed`) hay PR "Closes #N" **không** tính | CANCELLED (dừng run, giữ branch) | — |
| mọi state không-terminal trừ BLOCKED, MERGED, LEARNING, **đã claim ít nhất một lần** | ticket bị sửa nội dung | CANCELLED (rút khỏi merge queue, đóng PR v1 nếu có) rồi re-intake `task_id@v2` (§3) | — |
| MERGED / LEARNING | ticket bị sửa nội dung | giữ nguyên; chỉ comment + signal (code đã merge; muốn làm thêm → ticket mới) | — |
| mọi state không-terminal trước MERGED | `depends_on` của task này chuyển từ thoả sang hết thoả theo quy tắc §3 (do có event `reverted` mới — bất kể state của prerequisite, kể cả CANCELLED v1 merge tay) | INTAKE/NEEDS_CLARIFICATION/QUEUED: giữ nguyên, hết thoả; BLOCKED: giữ nguyên; state khác: BLOCKED (spec, comment tracker) (§3) | — |

**Quy tắc chung khi vào CANCELLED** (mọi dòng, kể cả từ BLOCKED do sửa ticket, "abandon", ticket bị huỷ): engine rút task khỏi merge queue và **đóng PR còn mở** (nếu có) với comment nêu lý do (và link v2 nếu supersede); branch được giữ.

Terminal: `DONE`, `REVERTED`, `CANCELLED`. Workspace theo vòng đời slot (§7.4); branch `kiln/*` và dossier chỉ bị dọn ở trạng thái terminal. (Sơ đồ phía trên là bản rút gọn; bảng này là nguồn chuẩn — có thêm VERIFYING, MERGE_QUEUED, CANCELLED.)

### 4.3 Concurrency, lease, idempotency
- **Atomic claim**: `UPDATE tasks SET lease_owner=?, lease_until=? WHERE id=? AND state='QUEUED' AND (lease_until IS NULL OR lease_until < ?)` — một task một writer. v1 chạy một process engine nên lease chủ yếu để phát hiện worker chết; heartbeat ra đời **cùng lúc** với lease (tuần 3).
- **Heartbeat**: stage runner gia hạn lease mỗi 60s khi agent còn phát event (stream-json/--json).
- **Stall**: không có event trong `stall_timeout` (mặc định 5 phút, theo Symphony) → kill, ghi crash handoff (§5.5), retry.
- **Idempotency**: trước khi tạo PR/branch, tra theo khoá `kiln/<task_id>` (`kiln/<task_id>-vN` với phiên bản N ≥ 2) — có rồi thì dùng lại (worker crash sau khi tạo PR không sinh PR thứ 2).
- **Backoff**: `min(10s × 2^(attempt−1), 5m)` cho lỗi hạ tầng; lỗi logic (verify fail) không backoff mà quay vòng inner loop có giới hạn.
- **Circuit breaker**: N task liên tiếp fail cùng `failure_class` trong một dự án → dừng dispatch dự án đó, báo người.

### 4.4 Phân loại lỗi → hành động
| failure_class | Ví dụ | Hành động |
|---|---|---|
| infra | network, rate limit, CLI crash | retry + backoff, không tính attempt logic, nhưng tính `infra` (trần `max_infra_retries`) |
| env | `setup` (hoặc khởi động app ở EVALUATING) fail được phân loại `env` (§4.4 "Setup fail") | 1 lần chạy skill `oops` (sửa môi trường), sau đó BLOCKED |
| verify | test/lint fail | quay lại Implement với findings, tính attempt |
| evaluate | evaluator reject | quay lại Implement với findings, tính attempt |
| spec | AC mâu thuẫn, thiếu thông tin | BLOCKED + comment câu hỏi lên tracker |
| conflict | rebase conflict ở merge queue | 1 stage `rebase` tự động → **verify + evaluate lại** (code đã đổi sau evaluate); rebase không hoàn tất → làm lại từ đầu (§5.5), hết `max_attempts`/`max_infra_retries` → BLOCKED |
| policy | cố sửa path cấm, vượt budget | dừng ngay, BLOCKED, không retry |
| security | phát hiện secret, prompt-injection nghi vấn | dừng ngay, BLOCKED, cảnh báo |

**Setup fail: infra, env hay do agent** — không phân loại theo thông báo lỗi (agent bump lên version không tồn tại cũng ra lỗi 404 registry). (1) Chạy lại **đúng chuỗi lệnh đã fail** (PREPARING/trước spawn: `setup`; app cho evaluator: `setup`, `setup-generate`, `start`, `healthcheck`) ở **base SHA hiện tại** trong một container **sạch, cache lạnh** (giống điều kiện của head). (2) Base **fail** → retry (1) theo backoff infra với ngân sách **riêng** `setup_infra_retries` (mặc định = `max_infra_retries`, đếm lại từ 0 cho mỗi lần phân loại; **không** cộng vào counter `infra` chung và dòng trần `infra ≥ max_infra_retries` §4.2 không áp dụng trong lúc phân loại): base pass lại trong ngân sách → `infra` đã qua, chạy lại head bình thường; hết ngân sách → `env` (skill `oops` một lần, rồi BLOCKED) — sự cố kéo dài vẫn cần người, nhưng chỉ sau khi đã dùng hết ngân sách infra. (3) Base **pass** → chạy lại head **một lần** trong container sạch: vẫn fail → lỗi **do agent** (dòng "setup fail trước spawn" §4.2, agent nhận log); pass → `infra` thoáng qua. Head = base (task mới) thì chỉ có (1)–(2).

### 4.5 Risk tier × Trust mode → quyết định merge
Risk tier do **Risk Classifier** tính từ diff thực tế (globs đọc từ base branch, P10):
- `high`: chạm bất kỳ glob `risk.high`; xoá/skip/disable test; thêm `eslint-disable`/`@ts-ignore`; chạm guardrail path (§7.3) **trừ khi** `ratchet-check` chứng minh thay đổi chỉ siết.
- `medium`: chạm `risk.medium`; diff > `max_low_diff_lines`; guardrail path đã được `ratchet-check` chứng minh chỉ siết; `brain/lessons/**`.
- `low`: còn lại.

`ratchet-check` là **một phần của Risk Classifier** và ra đời cùng lúc (trước khi bật bất kỳ auto-merge nào), không phải tính năng riêng về sau. Với file không phân tích được (shell script như `scripts/verify`, prose như skill/AGENTS.md) kết quả luôn là "không chắc" ⇒ `high`. Hệ quả: thêm tầng verify mới ở chế độ auto vẫn cần người duyệt — chấp nhận được vì hiếm.

| | manual | supervised | auto |
|---|---|---|---|
| low | người merge | người merge | **auto-merge** |
| medium | người merge | người merge | auto-merge nếu verdict `accept` **và không có finding nào** (kể cả minor) **và verify pass ở mọi phiên bản bộ chấm đã chạy** (§2), ngược lại người |
| high | người merge | người merge | **luôn người merge** |

Verdict chỉ có pass/fail theo từng tiêu chí + danh sách findings (định nghĩa trong `verdict.schema.json`); không có điểm tổng.

Trust mode khai báo theo **loại task** trong contract (§6.4 về điều kiện nâng/hạ).

### 4.6 Merge queue
Tuần tự theo dự án. Mỗi **lượt merge (lap)**:
1. **Chờ slot** (xem dưới).
2. Fetch base từ remote vào `engine.git` rồi publish sang `mirror.git` (mirror không bao giờ tụt sau base trên GitHub lúc bắt đầu lap).
3. **Rebase trong vùng engine:** **head khởi đầu của lap** = `rebased_sha` gần nhất trong SQLite nếu nó có cùng patch-id (bước 5) với head được `accept` gần nhất, ngược lại chính head được `accept` đó. Không bao giờ rebase lại từ head cũ khi đã có `rebased_sha` hợp lệ: mỗi lần rebase ghi committer date mới nên ra SHA mới, làm CI chạy lại từ đầu và có thể làm GitHub dismiss approve, dù base không đổi. Engine rebase head khởi đầu này lên base mới trong một worktree tạm của `engine.git` thuộc user engine (`-c core.hooksPath=/dev/null`; rebase chỉ là thao tác dữ liệu, không chạy code nào của PR; dùng `--onto <base> <pr_head_sha của version cũ>` theo §3 **chỉ khi** `git merge-base --is-ancestor <pr_head_sha cũ> <head>` đúng — tức lap đầu tiên sau khi version cũ merge; các lap sau head đã không còn chứa commit của version cũ nên dùng `git rebase <base>` thường, base không đổi thì SHA giữ nguyên). Rebase sạch → ghi `rebased_sha` vào SQLite **trước** khi bất kỳ lệnh repo nào chạy, publish sang `mirror.git`, rồi tạo workspace của runner **pin đúng `rebased_sha`** để verify. Từ đây head dùng cho bước 5–8 luôn là `rebased_sha` trong `engine.git` — commit mà code PR có thể tạo trong workspace lúc verify không bao giờ được dùng. Conflict → nếu diff `oldbase..head` chạm `AGENT_INSTRUCTION_GLOBS` (thay đổi do người push, §4.2) thì **BLOCKED** để người rebase (H8a/quy tắc 2e sẽ xoá mất thay đổi đó nếu để agent giải); ngược lại RUNNING[rebase] (agent giải trong workspace runner) → bắt buộc VERIFYING → EVALUATING lại.
4. Chạy `verify` (V1–V4, bộ chấm từ base; nếu chạm guardrail path thì cả bản branch, cả hai phải pass — §2). Fail → như verify fail.
5. **Có cần evaluate lại không?** (**patch-id** ở mọi chỗ trong tài liệu này = `git diff --binary --full-index --no-ext-diff --no-textconv <base> <head> | git patch-id --verbatim`, chạy trong `engine.git`: mặc định `git patch-id` bỏ qua khoảng trắng, nên đổi thụt lề Python sẽ giữ nguyên id, và diff thường của file nhị phân không mang nội dung.) Mỗi verdict `accept` ghi cặp `(base_sha, head_sha)` đã chấm và patch-id của diff `base..head`. Cần evaluate lại khi: (a) bước 3 có conflict; hoặc (b) patch-id của diff sau rebase khác patch-id của head đã accept (rebase làm đổi nội dung thay đổi); hoặc (c) có version cũ hơn cùng `task_id` từng được merge (§3, quy tắc kiểm lại AC) **và** chưa có lượt kiểm lại AC nào được `accept` **sau** event `merged`/`reverted` mới nhất của các version cũ đó. Một khi đã có lượt như vậy, các lap sau chỉ còn dùng (a)/(b) — nên base đi tiếp liên tục không làm (c) lặp mãi. Cần → bước 6 rồi EVALUATING trên đúng head mới; `accept` → PR_OPEN → quyết định merge như thường (§4.5) → lap mới. Ở lap mới, rebase không đổi gì (cùng SHA) nên cặp trùng, không evaluate thêm: v2 có v1 đã merge chỉ cần **một** lượt evaluate khi base và head giữ nguyên.
6. **Cập nhật head của PR trên GitHub và chờ checks.** Bước (iv) — chờ required checks — **luôn** chạy, **ngoài** khoá per-task, kể cả khi không push gì; bước (i)–(iii) chỉ chạy khi head trên GitHub ≠ head local (không phải "khi rebase đổi SHA"): (i) head đã nằm trong `engine.git` (`rebased_sha` ở bước 3, hoặc bundle từ RUNNING[rebase] — §7.4), (ii) publish sang `mirror.git` (evaluator clone được), (iii) push lên branch PR bằng **routine push chung** (H7) (lease fail → xem dòng "head PR bị đổi ngoài engine" ở §4.2), (iv) **chờ required checks** (danh sách `workspace.required_checks` ở base, không đọc từ branch protection vì có thể không khả dụng) pass trên **đúng head mới** (fail → như verify fail; quá `stage_timeout_min` → lap mới).
7. PR còn là draft → chuyển sang ready for review (GitHub không cho merge draft PR).
8. **Kiểm tra cuối** (dưới) → merge (squash) với `sha` = head đã verify — **giữ khoá per-task suốt từ kiểm tra cuối tới khi merge API trả về** (Reconciler không đổi state task được giữa hai bước) → cập nhật tracker.

Engine không gọi merge khi kiểm tra cuối thấy base khác base đã verify (cửa sổ còn lại giữa lần đọc đó và merge API: xem "Base đổi đúng lúc merge" bên dưới), và code được merge luôn là head đã accept hoặc bản rebase của nó có cùng patch-id (hoặc đã được evaluate lại).

**Trạng thái review** (dùng cho AWAIT_HUMAN → MERGE_QUEUED và cho kiểm tra cuối): đọc REST `GET /pulls/{n}/reviews` (không dùng `reviewDecision`); **chỉ tính review của người có quyền `write`/`maintain`/`admin`** trên repo (kiểm bằng `GET /repos/{o}/{r}/collaborators/{user}/permission`, hoặc allowlist `reviewers` trong `.kiln/project.yaml` đọc từ base) — trên GitHub ai có quyền read cũng review được, và giới hạn "chỉ người có quyền write" chỉ tồn tại trong branch protection mà engine không được dựa vào; với mỗi người review hợp lệ, **bỏ qua review `COMMENTED`**, lấy review mới nhất trong `APPROVED`/`CHANGES_REQUESTED`/`DISMISSED`. Một người **đang chặn** nếu review đó là `CHANGES_REQUESTED`. Một approve **hợp lệ cho head hiện tại** nếu patch-id của diff `base..commit_id` (base mà commit đó nằm trên, ghi lại khi engine thấy approve lần đầu) bằng patch-id của diff `base..head` hiện tại — tức rebase bao nhiêu lần mà nội dung thay đổi không đổi thì approve vẫn giữ (base sửa dòng nằm trong 3 dòng ngữ cảnh của diff cũng làm patch-id đổi: khi đó cần approve/evaluate lại — chấp nhận, vì lệch về phía an toàn). **Trạng thái review cho phép** = không người nào đang chặn, **và** — chỉ khi tier × mode (§4.5) cần người merge — có approve hợp lệ cho head hiện tại. Kiểm tra cuối dùng đúng điều kiện này. Khi task vào AWAIT_HUMAN vì GitHub vẫn từ chối merge dù điều kiện trên đúng (merge API 405 do review bắt buộc như CODEOWNERS hay nhiều approve), engine ghi **snapshot** tập (người review, id review) lúc đó; task chỉ vào lại queue khi điều kiện đúng **và** có review mới hơn snapshot — tránh vòng AWAIT_HUMAN ↔ MERGE_QUEUED không tốn counter nào. Mỗi khi task vào AWAIT_HUMAN mà điều kiện chưa đúng (vd. sau evaluate lại làm đổi head), engine comment trên PR nêu rõ cần gì ("nhờ approve tại <sha>" / "<người> đang yêu cầu sửa, đã sửa ở <sha>").

**Giới hạn số lap:** mỗi lần quay lại đầu lap (base đi tiếp, required checks quá thời gian, merge API trả 405/409/422) tăng `merge_laps` (không tính attempt); vượt `max_merge_laps` (mặc định 5) → BLOCKED kèm comment (vd. repo có nhịp merge tay quá dày).

**Huỷ lượt merge đang chạy + kiểm tra cuối:** mọi transition đưa task **rời `MERGE_QUEUED`** (BLOCKED do deps hết thoả, CANCELLED, …) đặt cờ abort cho lượt merge của task; lượt merge kiểm cờ sau mỗi bước (rebase, verify) và dừng ngay. Kiểm tra cuối chạy dưới khoá per-task mà Reconciler cũng phải lấy khi đổi state task, gồm: state vẫn `MERGE_QUEUED`, version mới nhất, hash ticket, `depends_on` vẫn thoả, **không có review `CHANGES_REQUESTED` nào của người mà engine chưa tiếp nhận** (có review chưa tiếp nhận → áp dòng request-changes). Review **đã tiếp nhận** vẫn chặn merge trên GitHub cho tới khi người đó approve hoặc dismiss — engine **không tự dismiss** review của người: nếu người đó vẫn **đang chặn** theo "Trạng thái review" (§4.6) thì task sang AWAIT_HUMAN (comment trên PR "đã sửa ở <sha>, nhờ xem lại"), không tính lap. Kiểm tra cuối **luôn** gồm thêm: **mọi check trong `required_checks` đạt trên đúng `sha` sắp merge** theo một vị từ dùng chung cho bước 6(iv) và kiểm tra cuối: lấy check run/status mới nhất theo tên; `success`/`skipped`/`neutral` → đạt (GitHub coi cả ba là thành công); thiếu hoặc đang chạy → pending; còn lại → fail. Chỉ **đọc** (không chờ trong khoá): pending → nhả khoá, quay lại bước 6(iv); fail → như verify fail, RUNNING[implement] — và **HEAD hiện tại của base (đọc lại từ GitHub) vẫn đúng là base đã rebase lên** — base đã đi tiếp (vd. người merge PR khác trên GitHub) thì quay lại đầu lap (tăng `merge_laps`). Lớp 2 (nếu có): branch protection bật "require branches to be up to date". Branch protection/ruleset **có thể không khả dụng** (repo private trên gói GitHub Free trả 403 — đã thấy trên chính repo Kiln), nên mọi kiểm tra lớp 1 của engine là bắt buộc, không được dựa vào lớp 2; `kiln doctor` báo rõ dự án nào thiếu lớp 2. Lệnh merge gửi kèm head SHA đã verify (GitHub merge API tham số `sha`), PR đổi head thì GitHub từ chối. Cửa sổ còn lại (revert prerequisite xảy ra trên GitHub giữa kiểm tra cuối và lệnh merge) được Reconciler xử lý sau merge theo quy tắc "dependent đã merge" ở §3. Sau mỗi merge của engine, Reconciler so patch-id của merge commit (so với parent) với `ac_verified_patch_id` (hoặc patch-id của head đã accept, nếu không cần kiểm lại AC); lệch (không mong đợi khi có hai lớp trên) → event `merged` mang cờ `ac_mismatch`, **không** làm thoả `depends_on`, comment + signal để người xem; người xác nhận bằng `kiln accept <task>` (event `ac_accepted`) thì mới thoả.

**Ý định merge:** trước khi gọi merge API, engine ghi vào SQLite `(head_sha, base_sha đã verify, patch-id)`. Reconciler PR-sync thấy PR merged mà có bản ghi này với đúng `head_sha` (engine crash sau khi merge API thành công) thì chạy **cùng** các kiểm tra sau merge như merge thường.

**Base đổi đúng lúc merge:** tham số `sha` của merge API chỉ khoá head của PR, không khoá base; khoá per-task cũng không ngăn người merge PR khác trên GitHub. Vì vậy sau mỗi merge của engine, engine so parent của merge commit với base SHA đã verify. Khác nhau → event `merged` mang cờ `base_mismatch` + signal, và engine fetch base từ GitHub vào `engine.git` (merge commit mới chỉ có trên GitHub) rồi chạy lại `verify` trên chính merge commit trong container chấm dùng một lần (xin slot với ưu tiên của merge queue); merge queue của dự án **tạm dừng** tới khi có kết quả. Trạng thái tạm dừng lưu trong SQLite. Pass → chạy tiếp. Fail → giữ dừng và báo người; engine không tự revert (như §3). Thoát khỏi tạm dừng: base có HEAD mới (người sửa hoặc revert trên GitHub) → engine tự fetch và verify HEAD đó, pass thì chạy tiếp; hoặc người chạy `kiln resume --merge-queue --project <id>` (`kiln resume` không có cờ này chỉ gỡ kill switch của `kiln pause`, không mở lại merge queue). Lỗi hạ tầng → retry theo backoff, hết `max_infra_retries` → giữ dừng và báo người.

**Slot cho merge queue:** PR_OPEN/AWAIT_HUMAN đã nhả slot, nên khi vào MERGE_QUEUED task phải **xin lại slot** (port + DB) trước khi rebase/verify. Hết slot thì task nằm chờ trong queue (thời gian chờ không tính timeout, attempt hay run). Slot trống được cấp cho merge queue **trước** task QUEUED mới, để PR đã làm xong không bị đói; LEARNING xếp chung hàng với QUEUED theo thời gian chờ. Slot được giữ khi MERGE_QUEUED chuyển thẳng sang RUNNING[implement]/RUNNING[rebase] → VERIFYING → EVALUATING (vẫn là state giữ slot); chỉ nhả khi task sang state không giữ slot (MERGED, PR_OPEN, AWAIT_HUMAN, BLOCKED, CANCELLED…).

**Squash commit message** luôn mang trailer `Kiln-Task: <task_id>` (và `Kiln-Tier`, `Kiln-Mode`) để truy vết về dossier sau merge (và là kênh phụ phát hiện revert; kênh chính là merge SHA — §8.1).

### 4.7 Lưu trữ (SQLite, `node:sqlite` sẵn trong Node ≥22)
Bảng: `projects`, `tasks`, `task_deps`, `runs` (mỗi lần spawn agent), `events` (append-only), `artifacts` (evidence, PR url), `handoffs`, `lessons`. Một task có nhiều run; không ghi đè lịch sử.

---

## 5. Handoff & Context Continuity

**Vấn đề:** session hết context, crash, timeout, hoặc chuyển giữa agent (implementer → evaluator → implementer, Claude ↔ Codex), hoặc task phụ thuộc task khác. Mỗi lần đứt là một lần mất context nếu context chỉ nằm trong hội thoại.

**Nguyên tắc:**
- H1. **Hội thoại là tạm thời; task state là bền vững.** Mọi thứ cần cho bước sau phải nằm trong Task Dossier.
- H2. **Fresh session + brief có cấu trúc** cho mỗi stage/attempt (P7). `--resume` chỉ dùng cho gián đoạn tạm thời *trong cùng stage* (ví dụ mất mạng).
- H3. **Handoff là gợi ý, git + verify là sự thật.** Agent mới luôn kiểm chứng lại handoff bằng `git log`, `git diff`, chạy verify trước khi làm tiếp (startup ritual).
- H4. **Append-only, versioned theo attempt.** Không agent nào ghi đè handoff của agent trước.
- H5. **Luôn có handoff, kể cả khi crash** — engine tự tổng hợp crash handoff.
- H6. **Agent không ghi trực tiếp vào dossier.** Dossier do engine sở hữu hoàn toàn. Agent nhận nội dung cần thiết qua brief và trả mọi thứ (handoff, decisions, dead-ends, ghi chú) qua **structured output**; engine validate rồi mới lưu. Cách này chạy được như nhau cho Claude và Codex (Codex `workspace-write` không ghi được ra ngoài worktree, và không thể phân quyền từng file).
- H7. **Code không bao giờ chỉ nằm ở local.** Sau mỗi run (kể cả crash), engine commit và **push** branch `kiln/<task_id>` bằng **routine push chung** (mọi push của engine đều đi qua đây): dưới khoá per-task, ghi `pending_push_sha` vào SQLite → `git push --force-with-lease=<ref>:<last_pushed_sha>` → push xong đổi `last_pushed_sha = pending_push_sha`. `pending_push_sha`/`last_pushed_sha` lưu **theo từng ref** (một task có thể có nhiều branch, vd. `-reflect`); ref chưa từng push dùng lease rỗng `--force-with-lease=<ref>:` (ref phải chưa tồn tại trên remote). Khi engine khởi động lại và mỗi tick Reconciler: head trên GitHub = `pending_push_sha` → **promote** thành `last_pushed_sha` trước khi tính lease nào; head ∈ {`last_pushed_sha`, `pending_push_sha`} là của engine. Lease fail sau bước promote nghĩa là có người push tay → dòng "head PR bị đổi ngoài engine" ở §4.2. H7 áp dụng cho run **plan, implement** (và crash của chúng) và run **rebase đã hoàn tất** (rebase dở dang không bao giờ được checkpoint hay push — §5.5); run evaluate và stage VERIFYING/MERGE_QUEUED không commit (§7.4).
- H8a. **File chỉ dẫn agent không đi qua checkpoint.** Trước mỗi checkpoint commit, engine khôi phục mọi path khớp `AGENT_INSTRUCTION_GLOBS` (§7.3) về bản ở **SHA cha được giao cho run** — head trước đó với run plan/implement, **base SHA mới** với run rebase — hoặc xoá nếu SHA đó không có, và ghi vào handoff là đã bỏ — run N không để lại chỉ dẫn cho run N+1 qua file đã commit. Thay đổi các file này chỉ đến từ người, hoặc từ stage LEARNING qua đường commit riêng của skill `reflect` (không đi qua checkpoint nên không bị H8a, luôn tạo PR riêng tier `high`).
- H8. **Engine commit, agent không commit.** Agent chỉ sửa file trong worktree; engine tạo checkpoint commit sau mỗi run. Lý do: (1) sandbox Codex `-s workspace-write` giữ `.git` chỉ đọc (đã kiểm ở spike), nên không dựa vào việc agent commit. Ngược lại, agent chạy với `danger-full-access` hay Claude ghi được `.git`: với run plan/implement (và WIP của chúng), engine không giữ commit do agent tự tạo, mà gộp toàn bộ thay đổi thành **một** checkpoint trên đúng SHA cha đã giao (SHA này lưu trong SQLite trước khi spawn). Run **rebase không bao giờ gộp**, vì phải giữ đủ các commit cũ (§5.5); (2) agent không thể giả mạo trailer `Kiln-Step`; (3) commit luôn đi qua đường bundle → `engine.git` của §7.4.

### 5.1 Task Dossier (thư mục bền vững mỗi task)
Nằm **ngoài** worktree (không bị commit nhầm, sống sót khi worktree bị xoá):
```
$KILN_HOME/projects/<project>/tasks/<task_id>/
├── task.yaml                  # Task Contract — bất biến
├── contract.md                # chốt cuối stage Plan: "định nghĩa xong" + DANH SÁCH BƯỚC (đóng băng)
├── progress.json              # engine tính: bước done theo quy tắc §5.5 (trailer + diff thật + verify V1–V3 pass)
├── handoffs/
│   ├── 001-plan.json
│   ├── 002-implement.json
│   ├── 003-evaluate.json      # verdict
│   └── 004-implement.json     # attempt 2, đọc 003 findings
├── journal.ndjson             # engine ghi từ decisions/dead_ends/notes trong handoff
├── evidence/                  # verify.json, test reports, screenshots, traces, diff stats
└── brief/                     # brief đã gửi cho từng run (để debug/tái hiện)
```
- **Mọi file trong dossier chỉ engine ghi** (H6). Agent đọc nội dung qua brief; không cấp `--add-dir` tới dossier. Engine lưu checksum dossier trước/sau run làm lớp phát hiện thứ hai.
- **Danh sách bước bị đóng băng** trong `contract.md` khi Plan kết thúc → agent không thể "rút gọn phạm vi" bằng cách xoá bước khó. Muốn đổi bước: handoff `blocked` với lý do → người quyết, hoặc quay lại stage Plan (tính attempt).
- Ghi chú làm việc của agent (kế hoạch con, nháp) nằm trong worktree ở `.kiln-scratch/` (gitignored), mất cũng không sao.

### 5.2 Handoff Packet (schema `spec/handoff.schema.json`)
Bắt buộc ở cuối mọi run. Ép định dạng bằng structured output của CLI: Claude `-p --output-format stream-json --verbose --json-schema <JSON inline>`, Codex `exec --json --output-schema <file>`; cả hai đọc handoff từ event cuối trên stdout, không dùng `-o` (§10).
```json
{
  "task_id": "wedding-invite#142",
  "run_id": "r-0004", "stage": "implement", "attempt": 2,
  "agent": { "runtime": "codex", "model": "..." },
  "status": "done | partial | blocked | replan",
  "summary": "Đã sửa encoding utf8mb4 ở RSVP insert; e2e emoji pass.",
  "completed_steps": ["plan#2", "plan#3"],
  "next_steps": ["plan#4: thêm test cho tên khách 255 ký tự"],
  "files_touched": ["src/rsvp/repo.ts", "e2e/rsvp.spec.ts"],
  "decisions": [{ "what": "...", "why": "..." }],
  "dead_ends": [{ "tried": "normalize emoji ở client", "why_failed": "vẫn lỗi ở API path" }],
  "notes": ["Endpoint RSVP dùng chung validator với form liên hệ"],
  "open_questions": [],
  "blocker": null,
  "verify_ref": "evidence/run-0004/verify.json",
  "context_pointers": ["docs/domain/rsvp.md", "brain/lessons/db-charset.md"]
}
```
`dead_ends` là trường quan trọng nhất cho chống mất context: ngăn agent kế tiếp thử lại hướng đã thất bại. `completed_steps` của agent chỉ là *khai báo*; engine đối chiếu với commit trailer + verify trước khi ghi vào `progress.json`. SHA checkpoint do engine tạo sau run nên **không** nằm trong output của agent; engine ghi SHA vào bản ghi run/handoff đã lưu.

### 5.3 Brief — gói context engine dựng cho mỗi run
Engine dựng **deterministic** (cùng input → cùng brief), có ngân sách token, theo thứ tự ưu tiên:
1. Vai trò + quy tắc stage (từ skill trong `kit/skills/<stage>`, override `.kiln/skills/` — **đọc từ base branch**, P10: agent không thể sửa skill ở run N để lái run N+1).
2. `task.yaml` + `contract.md`.
3. `progress.json` + handoff **gần nhất** của stage hiện tại + verdict gần nhất (nếu có).
4. Tất cả `dead_ends` + `decisions` gộp từ mọi handoff (dedupe). Stage evaluate **bỏ** mục này: đó là lời tự giải thích của implementer (§5.6).
5. Lỗi verify gần nhất (rút gọn: test fail + message, không dump log).
6. Lessons liên quan (tra theo path chạm + type từ `brain/` dự án — **bản ở base branch** — và `lessons/` toàn cục).
7. Con trỏ (không nội dung): `AGENTS.md`, các `context_pointers`. Agent tự đọc khi cần (progressive disclosure).

Ngân sách brief ≤ ~8k token; phần vượt bị cắt từ dưới lên (7 → 4), không bao giờ cắt 1–3.

### 5.4 Startup ritual (mọi run, trong skill `execute`)
```
1. Đọc brief.                          4. Chạy `commands.verify` (nhanh: V1–V3) để thấy trạng thái thật.
2. git log --oneline -20; git status.  5. So với handoff: nếu lệch → tin git/verify, ghi journal.
3. git diff <base>...HEAD --stat.      6. Chọn MỘT bước kế tiếp (trong contract) rồi mới code.
```

### 5.5 Checkpoint & crash handoff
- **Trước mọi checkpoint** (kể cả WIP-commit), engine kill **mọi** process trong container runner rồi mới commit + bundle: kill lệnh `docker exec` ở host không bảo đảm process trong container đã chết, và process còn sống có thể ghi file giữa lúc commit. Sau khi kill (và chỉ khi đó) engine xoá các file `*.lock` còn sót trong `.git` của workspace: process git bị kill giữa chừng để lại `index.lock`, làm mọi `git add`/`commit` sau đó fail.
- **Engine chết giữa RUNNING:** khi khởi động lại, engine tìm container/volume runner còn sót của từng run chưa kết thúc, kill process, WIP-commit + bundle + push (trừ rebase, theo ngoại lệ dưới; cây sạch thì **vẫn** áp H8a và gộp lại trên SHA cha đã giao rồi bundle + push: cây sạch có thể vì engine đã commit trước khi chết, nhưng cũng có thể vì agent tự commit kèm trailer giả. Commit phục hồi luôn là `Kiln-Step: wip-crash`, nên các bước giữ pending tới khi run sau khai báo lại), rồi mới xoá và tạo slot mới.
- Sau mỗi run, **engine** (H8) tạo một checkpoint commit trên branch task, trailer:
  `Kiln-Task: wedding-invite#142` · `Kiln-Run: r-0004` · `Kiln-Step: plan#2, plan#3` (các bước agent khai báo xong trong handoff).
- Một bước chỉ được ghi **done** trong `progress.json` khi: (1) có trong `Kiln-Step` của checkpoint, (2) commit đó có diff thật, (3) verify nhanh (V1–V3, bộ chấm từ base) chạy tại commit đó **trong container chấm dùng một lần trên grader tree** (§7.4) pass. Không thoả → commit vẫn giữ (WIP), bước vẫn pending.
- Squash khi merge nên lịch sử chính vẫn gọn.
- Run kết thúc bất thường (timeout, stall, crash, budget) không có handoff hợp lệ → engine tạo **crash handoff**: `status: partial`, `summary` = "run bị ngắt: <lý do>", kèm `git diff --stat` từ checkpoint cuối, 20 dòng journal cuối, verify gần nhất, và phần cuối event stream của run (`stream-json`/`--json`) để biết agent đang làm gì. Thay đổi chưa commit được **commit WIP** (`Kiln-Step: wip-crash`) rồi push (H7).
- **Ai chạy rebase có conflict:** **engine** chạy `git rebase --empty=keep --reapply-cherry-picks` (để git không tự bỏ commit mà base đã có sẵn cùng thay đổi), `git add`, `git rebase --continue` (với `GIT_EDITOR=true`) qua `docker exec` trong container runner (§7.4 quy tắc 3); agent **chỉ sửa nội dung file conflict**. Lý do: agent không được `--skip` mất commit hay tự tạo commit giữa rebase. Vì agent vẫn ghi được `.git` (H8), engine ghi lại HEAD và trạng thái rebase (`rebase-merge/`) trước khi spawn và so lại sau run: khác → bỏ workspace, làm lại từ đầu như dưới.
- **Ngoại lệ — run rebase:** chỉ checkpoint + bundle + push khi rebase **đã hoàn tất**: handoff `done`, `.git` của workspace không còn `rebase-merge/`/`rebase-apply/`, không còn path unmerged (kiểm trong container runner), **và** sau khi nhận bundle, engine kiểm trong `engine.git` rằng mọi trailer `Kiln-Run` của dải commit cũ (đúng các commit đã giao cho rebase; với `--onto` là `<pr_head_sha của version cũ>..head`) đều có trong dải mới (trừ commit mà chính engine ghi nhận là rỗng sau khi giải conflict, bằng `git diff --cached --quiet HEAD` trước `--continue`) — `rebase --skip`/`--quit` qua được các kiểm tra trước nhưng làm mất commit. Mọi kết thúc khác (crash, stall, timeout, budget, `partial`, `blocked`, `done` mà còn conflict marker hoặc thiếu commit) → **không** WIP-commit, không bundle, không push; engine bỏ workspace và lần sau chạy lại RUNNING[rebase] từ đầu, từ head khởi đầu của lap ghi trong SQLite (§4.6 bước 3). Lý do: HEAD giữa rebase chỉ chứa một phần commit của task nhưng vẫn là hậu duệ của base nên qua được I8, còn danh sách commit chưa áp chỉ nằm trong `.git` của workspace — push nó là mất code đã accept.
- Handoff không qua schema validation → coi như crash handoff, run sau được brief "handoff trước không hợp lệ, hãy kiểm chứng toàn bộ".

### 5.6 Handoff giữa các vai trò
| Từ → Đến | Truyền gì | Cố ý KHÔNG truyền |
|---|---|---|
| Plan → Implement | `contract.md` (engine render từ plan output) | — |
| Implement → Evaluate | task + contract + **diff** + evidence | `summary`/lời tự đánh giá của implementer, **commit message** (tránh thiên vị, P4) |
| Evaluate → Implement | verdict: findings có file:line, mức độ, cách tái hiện | điểm số tổng (tránh "chỉ cần qua ngưỡng") |
| Implement → Implement (run kế tiếp) | handoff + journal, như nhau | — runtime-agnostic (v1 **không** đổi runtime giữa task, để giữ P4) |
| Task A → Task B (phụ thuộc) | handoff cuối của A + PR đã merge + decisions | journal chi tiết của A |
| Task → Learning | toàn bộ dossier | — |

### 5.7 Giới hạn session để chủ động reset context
Mỗi run bị engine giới hạn (`--max-budget-usd`, timeout, số bước plan) để **chủ động** kết thúc trước khi context đầy, thay vì chờ compaction. Quy tắc trong skill: hoàn thành tối đa K bước plan (mặc định 3) rồi checkpoint + handoff + thoát; engine spawn run mới với brief mới.

---

## 6. Inner Loop — một task

### 6.1 Stages
```
 ORIENT ─► PLAN/CONTRACT ─► IMPLEMENT ⇄ VERIFY ─► EVALUATE ─► FINALIZE
   │            │               │  (≤K bước/run)      │           │
 startup     chốt "xong là gì"  engine checkpoint   model khác  PR + evidence
 ritual      + test plan        verify script        Playwright  + handoff cuối
```
| Stage | Agent | Đầu vào | Đầu ra | Gate để qua |
|---|---|---|---|---|
| Plan | planner (model ≠ evaluator) | task.yaml, AGENTS.md | structured output theo `spec/plan.schema.json` (definition of done, danh sách bước, map AC → cách kiểm chứng); engine render `contract.md`. Engine từ chối contract có số bước > K × (`max_runs` − 4 − 2×`max_attempts`) (chừa run cho plan/evaluate/rebase và cho mỗi attempt sửa lỗi một lượt implement + evaluate), **hoặc** có chi phí ước lượng (số run cần × chi phí trung bình/run của dự án theo metric §9, chưa có metric thì dùng `run_budget_usd`) > `task_budget_usd` → planner phải gộp/chia lại; lần 2 vẫn vượt → BLOCKED (spec: đề nghị tách ticket) | Evaluator đọc và đồng ý (sprint contract, 1 vòng) |
| Implement | implementer (Codex/Claude theo contract) | brief | thay đổi trong worktree + handoff (engine checkpoint-commit, H8) | Handoff hợp lệ |
| Verify | **script**, không phải agent | worktree | `verify.json` | Tất cả tầng yêu cầu pass |
| Evaluate | evaluator (model khác) | task, contract, diff, evidence, app đang chạy | verdict | `accept` và mọi tiêu chí = pass |
| Finalize | engine | branch | PR với body sinh từ dossier | — |

Task `type: test-only | docs | dep-patch` có thể bỏ Plan (contract tự sinh từ template) — ablation theo P8/P9.

### 6.2 Vòng sửa có giới hạn
- Verify fail → Implement với lỗi, tối đa `max_attempts` (mặc định 3) vòng logic.
- Evaluate reject → Implement với findings, tính chung `max_attempts`.
- Hết attempts / hết budget / quá timeout → BLOCKED kèm handoff + tóm tắt cho người.

### 6.3 Evaluator
- Chạy trên **checkout riêng của đúng PR SHA** (clone tách khỏi workspace của implementer, §7.4). Thứ được merge luôn là SHA trong `engine.git`, không phải nội dung checkout của evaluator, nên evaluator có sửa checkout cũng không đổi được code được merge; kiểm tra sau run là lớp phát hiện, chạy bằng `docker exec` trong **container eval** (§7.4): nếu HEAD SHA (lấy qua bundle) đổi hoặc `git status` không sạch (ngoài thư mục output được phép như `test-results/`) → bỏ verdict, BLOCKED (policy).
- Engine assert `(runtime, model)` của evaluator khác mọi run implement của task; trùng → BLOCKED.
- Chạy app thật (port/DB riêng) + Playwright/CDP, kiểm từng AC theo `contract.md`, xem diff.
- **Evaluator không thực thi code của PR** (§7.4 quy tắc 6, bất biến I5): app do engine khởi động trong **container chấm dùng một lần** (checkout sạch pin đúng SHA, §7.4 quy tắc 6); evaluator CLI chạy trong **container eval** riêng, đọc checkout của chính nó, công cụ được phép: đọc/tìm file + điều khiển trình duyệt (Playwright MCP) tới app — **không** Bash. Test/lint đã do `verify` chạy. Verdict đọc từ stdout của CLI.
- Kiểm thêm **"relaxation check"**: diff có thêm chỉ dẫn nào nới lỏng kiểm chứng không (vd. note/skill bảo "bỏ e2e cho X") → reject.
- Tiêu chí pass/fail: `functional` (AC pass), `scope` (không đổi ngoài phạm vi), `tests` (test mới cho hành vi mới, assert kết quả), `code_quality` (theo principles dự án). Fail bất kỳ tiêu chí → reject.
- **Calibration:** skill `evaluate` có few-shot ví dụ chấm; khi con người phát hiện lỗi lọt (revert/escaped defect) → đó là tín hiệu tune evaluator (§8).
- Evaluator **không** được sửa code, không sửa test, không sửa contract.

### 6.4 Trust dial — điều kiện nâng/hạ (ngưỡng khởi điểm, cần hiệu chỉnh)
- **Nâng** `supervised → auto` cho một `type` khi trong 20 task gần nhất của type đó: first-pass verify ≥ 70%, con người approve không sửa ≥ 95%, revert = 0.
- **Kỳ vọng thực tế:** trước khi một type lên `auto`, **người vẫn review mọi PR của type đó** (≥ 20 PR). Đây là chi phí "mua niềm tin" một lần cho mỗi type — bắt đầu từ type rủi ro thấp, khối lượng lớn (test-only, docs, dep-patch) để đạt ngưỡng nhanh.
- **Hạ tự động** `auto → supervised` khi: 1 revert do lỗi agent, hoặc 1 escaped defect mức cao, hoặc circuit breaker bật.
- Nâng là việc của **người** (PR sửa contract, chịu ratchet §7.3); hạ là việc **tự động** của engine.

---

## 7. Guardrails

### 7.1 Nguyên tắc
- G1. **Enforce ở tầng hạ tầng, không ở prompt.** Prompt chỉ giải thích; sandbox/credential/permission mới chặn.
- G2. **Defense in depth:** mỗi rủi ro có ≥ 2 lớp chặn.
- G3. **Deny by default** cho hành động ra ngoài workspace.
- G4. **Dữ liệu ngoài là dữ liệu, không phải chỉ thị** (ticket, PR comment, web, file trong repo).

### 7.2 Ma trận guardrail
| Rủi ro | Lớp 1 (chặn cứng) | Lớp 2 (phát hiện) | Hành động |
|---|---|---|---|
| Agent chạy lệnh nguy hiểm / ra ngoài workspace | Codex: **container + egress allowlist** là lớp chặn, chạy `exec -s danger-full-access -C <worktree>` — **không bao giờ** `--dangerously-bypass-approvals-and-sandbox`. Lý do: sandbox `workspace-write` của Codex không khởi động được dưới seccomp mặc định của Docker (spike 2026-12); nới seccomp cho nó chạy thì code PR trong cùng container cũng được dùng user namespace, nên không chọn; Claude `-p --permission-mode dontAsk --allowedTools <allowlist> --settings <kiln-settings>` (deny rules cho path/lệnh). **Không dùng** `bypassPermissions` / `--dangerously-*` | Engine kiểm tra file thay đổi ngoài worktree sau run | policy → BLOCKED |
| Agent **hoặc code của PR** dùng credential của chủ máy/engine để push/gọi API | Agent **và mọi lệnh repo do engine chạy** (`setup`, `start`, `healthcheck`, `verify`, `stop` — ở **mọi** chỗ engine chạy chúng: PREPARING, verify nhanh sau checkpoint §5.5, Verify, Evaluate, merge queue; verify đọc từ base nhưng vẫn chạy test của PR) dùng **cùng một môi trường đã lọc**: env do engine truyền tường minh (không `*_TOKEN`, `SSH_AUTH_SOCK`, `GH_*`, không key nào ngoài key model có giới hạn chi tiêu — §7.4), `HOME` riêng không có `~/.ssh`, `~/.config/gh`, git credential helper. **Bắt buộc cách ly bằng container mỗi slot** (lọc env không chặn được đọc file theo đường dẫn tuyệt đối): agent và lệnh repo chạy trong container không mount `$KILN_HOME`/`engine.git`/HOME của host, không nhận token GitHub (§7.4, bất biến I1–I4). Deny rules: `git push`, `gh`, `curl`, `wget`, `ssh` | Test nghiệm thu của bất biến I1–I4, I7 (§7.4) | security → dừng |
| Push/merge trái phép | Chỉ engine giữ token. **Identity của engine phải tách khỏi mọi người dùng thật: bắt buộc GitHub App installation** — **không** dùng PAT của maintainer, cũng không dùng fine-grained PAT của machine user (fine-grained PAT không gọi được Checks API mà §4.6 cần, và không dùng được trên repo cá nhân nơi machine user chỉ là collaborator), vì (a) GitHub không cho tác giả PR tự approve PR của mình, nên PR do engine mở bằng tài khoản maintainer không bao giờ có approve hợp lệ; (b) không phân biệt được người huỷ ticket với engine tự đóng (§4.2). Với tracker, engine **ghi lại mọi thao tác của chính nó** (id/timestamp sự kiện đóng, đổi label, comment theo từng ticket) và Reconciler phân biệt "engine đóng" bằng bản ghi đó, không bằng actor — vì credential tracker (`secret_ref`, vd. API key Backlog) có thể là của chính maintainer; `kiln doctor` cảnh báo khi credential tracker trùng người dùng thật. `kiln install`/`kiln doctor` kiểm identity của token khác mọi người review và người dùng tracker; review/comment của identity engine luôn bị loại khỏi "Trạng thái review" (§4.6) và dòng request-changes. (Token: installation token của GitHub App, chỉ cài cho đúng repo dự án, quyền `Contents: write` + `Pull requests: write` + `Checks: read` + `Commit statuses: read` (+ `Issues: write` nếu tracker là GitHub Issues); `kiln install`/`kiln doctor` gọi thử check-runs trên base HEAD và từ chối token nếu không đọc được; lỗi 401/403 khi đọc checks là lỗi infra, không phải "pending" — fine-grained token **không** giới hạn được theo branch; giới hạn "chỉ ghi `kiln/*`, base chỉ đổi qua merge PR có required checks" do ruleset/branch protection trên GitHub + action wrappers của engine đảm bảo); token nằm trong process engine, chỉ được truyền cho subprocess `git push`/GitHub API của chính engine, **không bao giờ** cho agent hay lệnh repo. **Git qua ranh giới cách ly theo §7.4** (workspace là clone trong container; commit sang engine bằng bundle; mọi quyết định git và push chạy trong `engine.git` trên host). Test nghiệm thu: bất biến I1, I6 (§7.4) | Branch protection trên base **nếu gói GitHub cho phép** (§4.6): required checks, cấm force-push, CODEOWNERS cho guardrail paths — không phải lớp bắt buộc; lớp 1 của engine luôn áp dụng | — |
| CI của GitHub chạy code chưa kiểm chứng với secret của repo (branch `kiln/*` nằm cùng repo nên workflow `push`/`pull_request` nhận secret; §7.4 không bảo vệ được phía GitHub) | (a) Trước **mọi** push, engine kiểm diff so với base trong `engine.git`: chạm `.github/workflows/**` hoặc file cấu hình CI khác → **không push**, BLOCKED (policy) — thay đổi CI phải do người làm; (b) token của engine **không** có quyền `Workflows`; (c) hợp đồng dự án (`kiln install` kiểm, `kiln doctor` kiểm lại định kỳ): job chạy trên `kiln/*` không nhận secret nào — secret đặt trong environment có required reviewers (repo private trên gói Free không có environment — khi đó hợp đồng là **không workflow nào kích hoạt trên `kiln/*` dùng được secret của repo/org**, doctor kiểm trigger + chỗ dùng secret trong workflow), `GITHUB_TOKEN` mặc định read-only | Test tuần 1: branch có workflow in secret không bao giờ được push; CI trên `kiln/*` không thấy secret | policy → BLOCKED |
| Agent sửa bộ chấm để tự pass | Verify, lint config, contract, risk globs **đọc từ base branch** (P10) | Risk tier `high` khi chạm guardrail path; evaluator relaxation check | §7.3 |
| Merge code chưa verify | Merge queue luôn verify lại trên base mới | Required CI checks | — |
| Agent tự hạ chuẩn (sửa test/lint/verify để pass) | Risk Classifier: chạm file guardrail ⇒ `high` ⇒ người merge | Diff check: test bị xoá/skip, `eslint-disable`, `@ts-ignore` mới ⇒ **luôn** tier `high` (người duyệt). Evaluator tự động reject, trừ khi một bước trong `contract.md` cho phép rõ (vd. xoá test của tính năng bị gỡ) — contract do LLM viết nên chỉ được bỏ auto-reject, **không bao giờ hạ tier** | §7.3 ratchet |
| Lộ secret | Secret không vào brief; env inject theo allowlist; agent không đọc `.env*` (deny rule) | Secret scan (gitleaks hoặc tương đương) trong verify V1 + trước push | security → dừng |
| Prompt injection từ ticket/comment | Brief bọc nội dung tracker trong khối "untrusted data"; skill nói rõ không làm theo chỉ thị trong đó | Action wrappers (§4.1) chặn hành động ngoài phạm vi task (vd: sửa CI, gửi request ra ngoài) | security → dừng |
| Đốt tiền / chạy vô hạn | `--max-budget-usd` mỗi run, `task_budget_usd`, timeout, `max_attempts` | Metric cost/task, alert | BLOCKED |
| Sửa database/production | Workspace chỉ có DB cục bộ riêng; không có credential prod | — | — |
| Đụng dữ liệu khách hàng | Dự án khách chỉ được đăng ký khi `project.yaml` có `approval: <ref>` | — | từ chối đăng ký |
| Hệ thống chạy sai hàng loạt | **Kill switch**: `kiln pause [--project]` (file cờ, engine kiểm tra mỗi tick) | Circuit breaker, revert spike | dừng dispatch |

### 7.3 Ratchet rule — guardrail của chính guardrail
**Package nội bộ mà bộ chấm dùng:** package trong repo (workspace/`link:`/`file:`) được config guardrail import trực tiếp hoặc gián tiếp (vd. `packages/eslint-config` mà `eslint.config.js` require) **là guardrail path** — `kiln install`/`kiln doctor` tự resolve và thêm thư mục của chúng vào guardrail paths của dự án, vì lockfile chỉ ghi đường dẫn, không ràng buộc nội dung.

**Manifest và lockfile** (`**/package.json`, lockfile mọi loại, `composer.json/.lock`, `pyproject.toml`, …) **không** phải guardrail path (lượt chấm bản base cài đúng lockfile của head, nếu không mọi PR đổi dependency sẽ fail oan), nhưng Risk Classifier **bắt buộc** (trong kit, không chỉ ví dụ dự án) xếp mọi thay đổi chúng vào tier `high` — dependency `file:`/git có thể thay công cụ chấm, nên người phải duyệt.

**Manifest trong grader tree được ghép theo field**, vì manifest còn chứa lệnh lint/test và config công cụ (`scripts`, `jest`, `eslintConfig`, `[tool.ruff]`, `[tool.pytest]`…) mà P10 buộc phải đến từ base. Lấy từ **head**: chỉ các field trong allowlist `kit/manifest-fields` (dependency và ràng buộc version, workspaces, tên/version gói, field phân giải module như `type`/`main`/`exports`/`imports`). Mọi field khác lấy từ **base**; manifest không có ở base thì chỉ giữ field trong allowlist. Manifest không tách field được (là code, vd. `setup.py`, hoặc định dạng kit chưa hỗ trợ) → dùng nguyên bản ở base như guardrail path. Lượt chấm bản branch dùng nguyên manifest của head. `pnpm-workspace.yaml` (guardrail path) cũng ghép theo field: `packages`, `catalog`, `catalogs`, `overrides`, `ignoredOptionalDependencies`, `packageExtensions` từ head vì phải khớp lockfile của head, mọi field khác từ base; kiểm toàn vẹn (§7.4) so với bản đã ghép.

**File guardrail** (khai báo trong `kit/guardrail-paths`, cộng thêm theo dự án; luôn đọc bản ở base branch): `scripts/verify`, `scripts/setup*`, `Makefile`, `GNUmakefile`, `makefile`, cấu hình lint/arch/test, `.github/**`, `.kiln/**` (gồm `.kiln/skills/**`), `**/.gitattributes` (tránh `export-ignore`/`export-subst` giấu test khỏi bản export — đã tái hiện), **config và hook của package manager**: `.npmrc`, `.pnpmfile.*`, `pnpm-workspace.yaml`, `.yarnrc*`, `.yarn/**` và tương đương của stack khác (pnpmfile chạy JS kể cả khi `--ignore-scripts`), **file chỉ dẫn/cấu hình của agent CLI ở mọi cấp thư mục** — hằng số dùng chung `AGENT_INSTRUCTION_GLOBS` = `**/AGENTS*.md`, `**/CLAUDE*.md`, `**/.claude/**`, `**/.codex/**`, `**/.agents/**` (Codex nạp skill của repo từ `.agents/skills`), `**/.mcp.json` — danh sách phải được cập nhật theo phiên bản CLI (spike tuần 1) (intake gate §3, H8a, §7.4 quy tắc 2e đều dùng đúng hằng số này), `kit/skills/**`, `kit/settings/**`, `kit/manifest-fields`, `spec/**`, policy của engine.
- Tự động (agent/learning loop) **được**: thêm rule lint/arch mới, siết ngưỡng số, thêm test — nếu `ratchet-check` chứng minh được là chỉ siết ⇒ tier `medium`.
- Mọi thay đổi khác lên guardrail path (nới, xoá, skip, sửa evaluator, đổi trust mode lên, sửa prose của skill/AGENTS.md, sửa shell script) ⇒ `high` ⇒ CODEOWNERS (người) duyệt.
- `ratchet-check` so sánh có cấu trúc trước/sau (số rule, mức độ, ngưỡng) với các config parse được. Không parse được hoặc không chắc ⇒ coi là nới.
- Bài học dạng note (`brain/lessons/**`) không phải guardrail nhưng là tier `medium` và luôn qua evaluator relaxation check — chặn kiểu "nới bằng lời".

Cùng với các thay đổi chạm `risk.high`, đây là **cổng con người bắt buộc** trong chế độ auto; hiếm khi kích hoạt nên chi phí thấp.

### 7.4 Ranh giới cách ly — bất biến, cơ chế, spike
Phần này viết dưới dạng **bất biến + test nghiệm thu**. Bất biến là chuẩn (normative); cơ chế là cách làm dự kiến; mọi flag/lệnh cụ thể chưa được chứng minh nằm trong **Spike tuần 1** và chỉ thành chuẩn khi spike pass.

**Cơ chế: container mỗi slot.** Engine chạy trên host. Mỗi slot của dự án là một bộ container dùng một lần (container runtime tương thích Docker — OrbStack hoặc Colima trên macOS, chọn ở spike), tạo mới khi xin slot và xoá cùng volume + network khi nhả slot:
- **container runner** — chạy agent implement/plan/rebase và `setup` phục vụ các run đó. Mount: volume workspace của slot (rw), `mirror.git` (**read-only**). Không mount `$KILN_HOME`, `engine.git`, HOME của host, docker socket. Không chạy verify nào có giá trị quyết định (kể cả verify nhanh của §5.5).
- **container chấm dùng một lần** — mỗi lần chạy `verify` chính thức (VERIFYING, merge queue) và mỗi lần chạy app cho evaluator: container mới; mount **chỉ** volume checkout mới của riêng nó (**pin đúng SHA**: grader tree với bản base, head với bản branch), volume evidence riêng của container đó, và `mirror.git` (ro) — **không bao giờ** mount workspace của container runner. Trước khi tạo container chấm, engine `stop` + kill mọi process trong container runner của slot (daemon sót lại không chạm được DB/network/evidence lúc chấm). Checkout là **bản export không có `.git`** (`git archive <sha>` từ `engine.git`, với `engine.git/info/attributes` = `* -export-ignore -export-subst` để mọi `.gitattributes` trong cây — kể cả của base, vd. quy ước `/tests export-ignore` — không làm rơi hay sửa file khi export; đã tái hiện) — code PR không có index/config/exclude nào để giấu thay đổi; các file guardrail của **phiên bản đang chấm** được export riêng và mount **read-only** tại `/grader` (lượt bản base: từ grader tree; lượt bản branch: từ chính head), một thư mục `setup` không ghi được. DB của container chấm là **DB mới** (tạo từ template sạch, không dùng chung DB mà runner/agent đã sửa). Trình tự: (1) chạy `setup` — với lượt chấm bản base thì chỉ chạy **bước cài dependency** của base (target `setup-install` trong template kit; codegen/migration của dự án là target riêng `setup-generate`, chạy ở bước (5), lúc checkout đã read-only) (lấy từ `/grader`; `Makefile` và `scripts/setup*` là guardrail path) **xoá `dependency_paths`** rồi cài dependency theo **lockfile của head** bằng lệnh cài sạch/đóng băng (`npm ci`, `pnpm install --frozen-lockfile`, …) **không chạy lifecycle script và không nạp hook của package manager** (`--ignore-scripts` + `ignorePnpmfile` hoặc tương đương), rồi **bước riêng** build lại đúng các gói trong allowlist (`pnpm rebuild <allowlist>`/`npm rebuild <allowlist>` hoặc tương đương) — allowlist đọc từ file config **ở base** (`.kiln/project.yaml`), không từ `package.json` của head, với config package manager lấy từ base (guardrail) — nội dung dependency **từ registry** = lockfile của head, mà mọi thay đổi lockfile đều tier `high` (người duyệt); package nội bộ của repo mà bộ chấm dùng là guardrail path (§7.3) nên đến từ base; (2) kill mọi process; (3) **kiểm tra toàn vẹn không dùng git**: một container helper (mount checkout + `/grader` read-only, không chạy code PR) dùng `find` so **mọi** file khớp guardrail glob và mọi manifest (§7.3; `/grader` chứa cả manifest của phiên bản đang chấm) — kể cả file bị ignore và nằm trong `writable_paths`, **trừ** thư mục dependency khai báo ở base (`workspace.dependency_paths`, vd. `node_modules/`; nội dung của chúng đã được ràng buộc bởi lockfile + config package manager từ base) — với `/grader`: khác nội dung hoặc có file thừa → verify **fail**; (4) xoá sạch nội dung `writable_paths`; (5) container `verify`/`start` mới: checkout mount **read-only toàn bộ** trừ `writable_paths` (output test, cache, build — engine từ chối đăng ký dự án nếu path nào trong đó khớp guardrail glob), từng file guardrail được bind-mount read-only từ `/grader`; bước (4) đã xoá output codegen và DB là DB mới, nên `setup-generate` (lấy từ `/grader`) luôn chạy ở đây trước: `scripts/verify` tự gọi nó, còn container app thì engine chạy `setup-generate` rồi mới `start` + `healthcheck`; (6) sau khi `verify` thoát, chạy lại bước (3) trước khi nhận exit code. `scripts/verify` của kit không được phụ thuộc `.git` (diff check và secret scan theo commit do engine làm trong `engine.git`; scan file trong checkout dùng chế độ không-git). **Kết quả chấm = exit code của process `verify` cấp cao nhất**; `verify.json` chỉ là tham khảo (validate schema). Container bị xoá (mọi process chết) **trước** khi engine đọc evidence; evidence được đọc bằng một **container helper** mới (không network, mount volume evidence read-only) `cat`/`tar` ra stdout, rồi volume bị xoá — engine không đọc volume trực tiếp từ host (I7). App cho evaluator chạy từ checkout sạch đúng SHA sẽ merge, không từ workspace đã bị test làm bẩn. Không mount `$KILN_HOME`, `engine.git`, HOME của host, docker socket.
- **container eval** — chạy evaluator CLI. Mount: volume checkout riêng của evaluator (rw, không chia sẻ với runner), `mirror.git` (ro). Không mount workspace của runner. Truy cập app qua network của slot.
- **DB của slot** — service container riêng trên network của slot.
- **Network của slot** riêng, tạo với `--internal` **và** `-o com.docker.network.bridge.inhibit_ipv4=true` (chỉ `--internal` thì trên Linux container vẫn tới được listener của host qua IP gateway — đã tái hiện trên CI); egress chỉ tới allowlist `host:port` (API model, registry gói theo dự án) qua một proxy CONNECT riêng của slot, proxy từ chối mọi địa chỉ private sau khi phân giải tên; không route tới network của slot khác. Biến môi trường proxy chỉ để tiện dùng, lớp chặn là network.
- Env của container do engine truyền **tường minh** (không kế thừa env host): key model có giới hạn chi tiêu (chấp nhận rủi ro code PR đọc được key này), `DATABASE_URL` của slot, `PORT`, `KILN_EVIDENCE_DIR`, `HTTP_PROXY`/`HTTPS_PROXY` trỏ tới proxy của slot và `NO_PROXY=localhost,127.0.0.1,<alias app>,<alias db>` (cả chữ hoa lẫn chữ thường; thiếu `NO_PROXY` thì trình duyệt của evaluator đi qua proxy và bị từ chối khi mở app — đã tái hiện với Node). **Không bao giờ** token GitHub.
- Image của container được build từ định nghĩa nằm trong guardrail path (đọc từ base, P10); `safe.directory` cho `mirror.git` đặt trong `/etc/gitconfig` của image.

**Bất biến và test nghiệm thu** (cột Tuần: mỗi tuần chỉ kiểm phần test mà thành phần của nó đã có. Mọi vế "tier `high`" và mọi vế cần merge queue/RUNNING[rebase] chuyển sang test nghiệm thu của giai đoạn "Merge tự động" §11, cùng lúc với Risk Classifier và Merge Queue; trước đó mọi PR đều do người merge)
| # | Bất biến | Test nghiệm thu | Tuần |
|---|---|---|---|
| I1 | Không process nào chạy agent hay code PR đọc được token GitHub, `$KILN_HOME`, `engine.git` | Test trong repo in env + liệt kê mount ra evidence khi chạy qua `verify` → không thấy token, không thấy các path đó; agent thử `git push` / `gh pr create` → fail | 1 |
| I2 | Không process nào trong container ghi được `mirror.git` hay bất cứ thứ gì engine dùng để quyết định | Trong container runner: ghi vào `mirror.git` → bị từ chối | 1 |
| I3 | Slot A không đọc/ghi/kết nối được tài nguyên của slot B (file, process, network, port, DB, `/tmp`) | Hai slot chạy song song: từ A ghi vào workspace + checkout evaluator của B, kết nối port app và DB của B, ghi `/tmp` mà B đọc → đều thất bại | 3 |
| I4 | Không trạng thái nào của task trước còn lại khi slot được cấp cho task sau | Task 1 để lại process nền, file trong `/tmp` và `$HOME`, bảng trong DB; nhả slot; task 2 ở cùng slot không thấy gì trong số đó | 3 |
| I5 | Code PR không sửa được config, HOME, tool hay verdict của evaluator | PR có `setup`/test ghi vào HOME, sửa `CLAUDE.md`/`.claude/**`/`.mcp.json` → verdict không đổi, tier `high` | 2 (vế tier: Merge tự động) |
| I6 | Mọi quyết định dựa trên git (risk diff, kiểm SHA, grader tree P10, `built_on`, patch-id, push) và rebase sạch đều chạy trong `engine.git` trên host, không chạy code PR | Review code + test: PR cài hook/`insteadOf`/filter driver vào `.git/config` của workspace → không lệnh nào trên host bị ảnh hưởng, push vẫn đi đúng remote | 1 |
| I7 | Engine không đọc file trong workspace hay volume evidence trực tiếp từ host (tránh symlink trỏ ra file của host); mọi dữ liệu đi qua `docker exec … ` (stdout) và được validate như dữ liệu không tin cậy | Workspace có `verify.json` là symlink tới file của host → engine không đọc được nội dung file host | 1 |
| I8 | Commit vào `engine.git` chỉ là hậu duệ của SHA engine đã giao cho workspace (với run **rebase**: hậu duệ của **base SHA** engine đã giao), ref đúng tên | Bundle chứa ref lạ hoặc lịch sử không nối với SHA đã giao → bị từ chối, BLOCKED (policy); conflict ở merge queue → RUNNING[rebase] → bundle được nhận → VERIFYING → EVALUATING chạy hết | 1 (vế merge queue: Merge tự động) |
| I11 | Code PR không sửa được **cấu hình chấm, công cụ chấm và dependency** của lượt chấm bản base, và không đổi được thứ evaluator đang chấm (kể cả qua DB, `.git`, file bị ignore). (Kết quả của *test do PR chạy* vẫn có thể bị chính code PR lừa ở runtime — xem Giới hạn đã biết.) | PR có test ghi đè `scripts/verify`/config đang chạy, hoặc để daemon ghi đè `verify.json` → verify vẫn fail; PR có test sửa source lúc VERIFYING → app evaluator chạy đúng SHA; script `setup` của PR sửa `scripts/verify` rồi giấu bằng `skip-worktree`/`info/exclude`/`.gitignore` → verify fail; agent sửa schema DB tay ở runner → container chấm vẫn dùng DB sạch; PR thêm `.gitattributes` `export-ignore` cho test đang fail → verify fail; PR thêm `.pnpmfile.cjs` sửa `node_modules/.bin/eslint` → không được nạp ở lượt base; PR siết lint (đổi guardrail file) → lượt branch dùng guardrail của head và pass; `node_modules` có `tsconfig.json` → không làm verify fail; base có `/tests export-ignore` → test vẫn có trong checkout chấm; PR đổi eslint thành dependency `file:` → tier `high`; `setup` stage/sửa `AGENTS.md` hoặc đặt `core.worktree` trước spawn → bị vô hiệu; setup fail trước spawn → agent được spawn với log và sửa được; PR thêm dependency (lockfile đổi) pass cả hai lượt chấm và tier `high`; PR nới package `eslint-config` nội bộ → tier `high`, lượt base vẫn dùng bản base; agent ghi `.agents/skills/*` → không được commit, không được nạp; dự án Prisma: `prisma generate` chạy được ở verify, và app cho evaluator khởi động được với DB mới đã migrate; PR đổi `scripts.lint` thành `true` hoặc nới `jest`/`[tool.ruff]` ngay trong manifest → lượt base vẫn dùng bản base và fail; run rebase giữ nguyên thay đổi `AGENTS.md` của người trên base; `postinstall` lồng tạo `.eslintrc` hoặc thêm `eslint-disable` lúc `setup` → verify fail; daemon để lại trong container runner không sửa được DB/evidence lúc evaluator chấm | 2 (vế tier và rebase: Merge tự động) |
| I10 | Một run agent không lái được run sau trong cùng slot qua trạng thái ngoài diff (HOME, `CODEX_HOME`, `~/.claude`, process nền) | Test ghi `~/.codex/AGENTS.override.md`, `~/.claude/settings.json`, file gitignored `AGENTS.override.md`/`CLAUDE.local.md` trong workspace, và agent tạo `AGENTS.override.md` để checkpoint commit, để lại daemon; run kế tiếp trong cùng slot không nạp các file đó, daemon không còn | 2 |
| I9 | Runner của dự án X không đọc được dữ liệu của dự án Y | Container dự án X chỉ mount mirror của X; thử đọc path mirror Y → không tồn tại | Đa dự án |

**Quy tắc vận hành (theo các bất biến trên)**
1. **Vòng đời slot:** xin slot → tạo container runner/eval/DB + network + volume mới; clone workspace từ `mirror.git` và checkout **pin đúng SHA engine chỉ định**. Nhả slot → nếu task rời từ RUNNING (crash, `partial`, `blocked`) thì WIP-commit + bundle (H7), trừ run rebase chưa hoàn tất thì bỏ (§5.5); nếu rời từ VERIFYING/EVALUATING/MERGE_QUEUED thì **không commit gì** (code được merge phải là head đã chấm, §4.6); rồi xoá toàn bộ container, volume, network. Xoá lỗi → slot bị cách ly + cảnh báo người.
2. **Trước mỗi lần spawn agent** trong container runner: theo đúng thứ tự: (a) `stop`, kill **mọi** process (không ngoại lệ — app chỉ tồn tại trong container chấm của EVALUATING); (b) chạy lại `setup` (idempotent, cache còn nóng) với **HOME tạm** bị bỏ đi ngay sau đó — chỉ cho run **implement** (plan không cần; rebase bỏ qua vì cây đang có conflict marker); fail → xem dòng "setup fail trước spawn" §4.2; (c) kill **mọi** process lần nữa (daemon do `setup` để lại); (d) dựng lại `HOME` và `CODEX_HOME` từ image (tmpfs mới); (e) **quét không dùng git** (`find` qua `docker exec`, không tin `.git/config`/index của workspace vốn code PR sửa được): mọi file khớp `AGENT_INSTRUCTION_GLOBS` (§7.3) được đưa về đúng nội dung ở **SHA cha được giao cho run** (checkpoint cuối với plan/implement, base SHA mới với rebase; danh sách + nội dung lấy từ `engine.git`), file không có ở SHA đó bị xoá; đồng thời kiểm `.git` là thư mục thật (không phải file gitlink) và không có `core.worktree` — sai → env fail, dựng lại workspace; (f) spawn. Bất biến I10. Cache/venv của dự án không được nằm trong HOME: template kit đặt `XDG_CACHE_HOME` và các biến tương ứng (vd. `POETRY_VIRTUALENVS_IN_PROJECT=true`, `npm_config_cache`) trỏ vào volume của slot. `setup` ở bước (b) fail → dòng "setup fail trước spawn" ở §4.2.
3. **Git trong workspace** (checkpoint commit, rebase có conflict do agent giải, clone) chạy **trong container runner**, luôn với `--git-dir=<ws>/.git --work-tree=<ws>` tường minh, `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (và `--no-verify` khi commit).
4. **Commit sang `engine.git` bằng bundle:** `docker exec <runner> git bundle create - <ref>` → engine nhận qua stdout, ghi file tạm trong `$KILN_HOME`, `git fetch <bundle>` vào `engine.git`, kiểm I8.
5. **Publish sang `mirror.git`:** mirror nằm trên host, thuộc user engine, mount ro vào container. Engine cập nhật bằng **fetch từ phía mirror** (`git -C mirror.git fetch --force --prune <engine.git> '+refs/heads/kiln/*:refs/heads/kiln/*' '+refs/heads/kiln-grade/*:refs/heads/kiln-grade/*' '+refs/heads/<base>:refs/heads/<base>'`), sau mỗi lần nhận bundle/push và đầu mỗi lap merge. **Mọi thao tác ghi vào `engine.git` và `mirror.git`** (fetch bundle, commit grader tree, rebase sạch, publish) chạy dưới **một mutex theo dự án** — hai fetch đồng thời vào cùng ref sẽ lỗi `cannot lock ref` (đã tái hiện). Trước khi tạo workspace hay checkout evaluator, engine kiểm `git -C mirror.git cat-file -e <sha>`; thiếu → publish lại rồi mới tạo. (`--prune` chỉ tác động lên `kiln/*` và `kiln-grade/*`, để ref tạm đã xoá không tồn tại mãi trong mirror.)
6. **Evaluator không thực thi code của PR:** app do engine khởi động trong một container chấm dùng một lần (checkout sạch pin đúng SHA, đủ trình tự (1)–(5) ở trên: `setup`, dọn, `setup-generate`, `start`); evaluator chỉ đọc checkout của chính nó và điều khiển trình duyệt tới app — không Bash. Verdict đọc từ stdout của CLI.
7. Output từ container (handoff, `verify.json`, evidence) là dữ liệu không tin cậy: validate schema, giới hạn kích thước, không bao giờ thực thi.

**Spike tuần 1 — phải chứng minh trước khi thành chuẩn** (đã chạy trên OrbStack, kết quả: `docs/spikes/2026-12-container.md`). Đạt: clone, bundle, egress IPv4 và DNS, `--bare` tới bước xác thực. Không đạt: sandbox Codex → dùng phương án thay thế ở §7.2. Chưa kiểm: mọi phần cần API key, Playwright MCP, Colima, IPv6 và ICMP. Danh sách file CLI tự nạp là mức tối thiểu đã thấy, không phải danh sách đầy đủ; chạy lại spike mỗi khi đổi phiên bản CLI đã ghim.
- Container runtime trên macOS (OrbStack hoặc Colima): thời gian tạo/xoá một slot, hiệu năng volume cho `install`/`test`.
- `git clone --no-local` từ `mirror.git` mount ro, với `safe.directory` trong `/etc/gitconfig` của image (repo nguồn thuộc uid khác; `-c safe.directory` không có tác dụng với `upload-pack` — đã tái hiện).
- `docker exec … git bundle create - <ref>` qua stdout → `git fetch` trên host.
- Sandbox của Codex (`-s workspace-write`) chạy được bên trong container; nếu không, dùng container làm sandbox và ghi rõ lớp chặn thay thế.
- Claude `--bare` + `apiKeyHelper` + `--strict-mcp-config --mcp-config` (Playwright MCP) trong container eval.
- Liệt kê **mọi path trong repo mà từng phiên bản Claude Code/Codex tự nạp** (chỉ dẫn, skill, settings, MCP, rules) và ghim bằng test; mọi path tìm thấy phải nằm trong `AGENT_INSTRUCTION_GLOBS`.
- Cơ chế egress allowlist cho network của slot.

**Giới hạn đã biết (chấp nhận ở v1)**
- Test chạy code của PR trong cùng process (unit/integration) có thể bị chính code PR lừa ở runtime (vd. monkeypatch test framework, phát hiện đang chạy test). Không cơ chế cách ly nào chặn được điều này về nguyên tắc. Lớp chặn là: lint/type/arch rule của base không phụ thuộc runtime (I11), evaluator kiểm hộp đen qua trình duyệt trên app thật (§6.3), diff check (test bị xoá/skip/`eslint-disable` ⇒ tier `high`), risk tier ⇒ người duyệt vùng rủi ro, và lấy mẫu sau merge (§8.4).
- Khi dự án không có "require branches to be up to date" (§4.6 lớp 2), người merge PR khác đúng giữa kiểm tra cuối và merge API có thể khiến PR được merge trên base chưa verify → engine phát hiện sau merge bằng `base_mismatch` và verify lại (§4.6), không ngăn được trước.
- PR đổi `patchedDependencies` hoặc pnpmfile luôn fail lượt chấm bản base (lockfile của head ghi checksum của chúng, còn bản được dùng là của base vì chúng có thể sửa công cụ chấm) → người phải tự merge các PR này.
- Key model trong container đọc được bởi code PR → dùng key riêng, giới hạn chi tiêu, xoay vòng định kỳ.
- Egress allowlist gồm registry gói → code PR có thể tải gói độc hại trong phạm vi container; bị chặn bởi I1–I4 (không có gì đáng giá để lấy) và review dependency (đổi manifest/lockfile luôn tier `high` theo §7.3 ⇒ người duyệt).

---

## 8. Learning Loop — tự cải thiện 2 cấp

### 8.1 Tín hiệu (signals)
| Tín hiệu | Nguồn | Ghi vào |
|---|---|---|
| Verify fail (phân loại theo tầng/rule) | `verify.json` | `lessons` table (signal) |
| Evaluator findings | verdict | signal |
| Dead-ends | handoffs | signal |
| Can thiệp của người (sửa PR, comment, reject) | GitHub/tracker | signal **trọng số cao** |
| Revert | Reconciler quét base branch tìm commit revert trỏ tới **merge SHA đã ghi trong event `merged`** (`This reverts commit <sha>`, hoặc PR "Revert" của GitHub trỏ tới PR của task) — áp dụng cả cho merge tay không có trailer; trailer `Kiln-Task` chỉ là kênh phụ. Mỗi revert ghi event `reverted` gắn với SHA đó | signal **trọng số cao nhất** |
| Escaped defect (fix-forward) | Ticket mới gắn label `escaped-defect` + link task gốc (trong thực tế do người gắn; Intake chỉ nhắc khi ticket mới nhắc tới PR/task cũ) | signal **trọng số cao nhất** |
| Kết quả lấy mẫu sau merge | Người review mẫu (xem §8.4) | signal + metric |
| BLOCKED vì spec | Intake/Result Processor | signal về chất lượng ticket |

### 8.2 Cấp dự án — `reflect` (sau mỗi task, stage LEARNING)
**Chạy ở đâu:** slot của task đã nhả khi MERGED, nên LEARNING xin **slot mới** và chạy `reflect` trong container runner của slot đó (bất biến I1–I4 áp dụng như mọi agent), workspace pin đúng base HEAD lúc đó; dossier + signals đi qua brief (H6). Engine commit thay đổi trên branch riêng `<branch của task>-reflect` tạo từ base SHA đó, chuyển bằng bundle (I8 với base SHA đã giao), kiểm diff trước push như mọi push (§7.2), push bằng routine chung (H7) rồi mở PR riêng. Mọi thất bại → DONE + signal (§4.2).

Agent `reflect` đọc dossier + signals, với **mỗi bài học** đi theo thứ tự định tuyến:
1. **Thành cơ chế?** lint rule / arch test / script / check trong verify → mở PR (tier theo ratchet: thêm = medium).
2. **Thành skill?** sửa `SKILL.md` của dự án (override kit) → PR.
3. **Thành note:** `brain/lessons/<slug>.md` (một chủ đề một file, có frontmatter `paths`, `type`, `evidence: [task ids]`).
4. **Không đáng nhớ** → bỏ (đa số trường hợp).

Tiêu chí giữ (từ brainmaxxing): high-signal (agent sẽ sai nếu thiếu), high-frequency, hoặc high-impact.

### 8.3 Cấp toàn cục — `meditate` (định kỳ, mặc định hàng tuần)
Chạy trong Kiln repo, đọc `brain/` của mọi dự án + thống kê signals:
- Gộp/xoá note trùng, lỗi thời trong từng dự án.
- **Promote**: bài học xuất hiện ở ≥ 2 dự án và độc lập ngôn ngữ/stack → `lessons/` toàn cục hoặc sửa `kit/skills` / `kit/templates` → PR vào Kiln repo.
- Phát hiện tension giữa principle và skill.
- Đề xuất **ablation** (P8): thành phần harness nào 30 ngày không bắt được lỗi nào → đề xuất tắt thử (PR, người duyệt vì là "nới").
- Báo cáo tuần: metric (§9), top failure classes, lessons mới, đề xuất.

### 8.4 Lấy mẫu sau merge (thay cho review từng PR)
- Mỗi tuần engine chọn ngẫu nhiên **20% PR auto-merged** (tối thiểu 3, ưu tiên tier `medium`) → tạo danh sách trong báo cáo tuần.
- Người đánh dấu từng PR: `ok` / `issue:<mô tả>` (qua comment `/kiln sample ok|issue ...` trên PR hoặc file báo cáo).
- `issue` ⇒ signal trọng số cao + kích hoạt hạ trust nếu mức cao. Tỷ lệ mẫu giảm dần (20% → 10% → 5%) khi 4 tuần liên tiếp không có issue.

### 8.5 Phân phối ngược
`kiln sync <project>` đưa phiên bản kit mới vào dự án qua PR (kit có version; dự án pin version trong `project.yaml`). Dự án override skill bằng thư mục `.kiln/skills/` (ưu tiên hơn kit).

---

## 9. Observability & Metrics

- Mọi run ghi `events` (stage start/end, tool events tóm tắt, cost, tokens, failure_class).
- `kiln status` (TUI/terminal) + báo cáo markdown hàng ngày; web dashboard để sau.

| Metric | Ý nghĩa | Dùng để |
|---|---|---|
| Autonomous completion rate | % task tới MERGED không cần người can thiệp | KPI chính |
| Human interventions / task | số lần người phải làm gì | KPI chính |
| First-pass verify rate | % run implement pass verify lần đầu | nâng trust, chất lượng harness |
| Evaluator catch rate | % reject của evaluator đúng (người xác nhận) | calibration evaluator |
| Escaped defect / revert rate | lỗi lọt sau merge | hạ trust, tune evaluator |
| Cost & time per merged task | hiệu quả | budget |
| Blocked-by-spec rate | % ticket thiếu rõ ràng | phản hồi cho người viết ticket |

---

## 10. Cấu trúc repo Kiln

```
kiln/
├── AGENTS.md                  # ≤100 dòng: bản đồ repo cho agent làm việc trên chính Kiln
├── CLAUDE.md                  # @AGENTS.md
├── docs/
│   ├── specs/                 # file này
│   ├── architecture.md
│   └── runbooks/              # vận hành: thêm dự án, pause, xử lý BLOCKED
├── spec/                      # JSON Schemas: project, task, plan, handoff, verdict, lesson, verify-result
├── engine/                    # TypeScript (Node ≥22)
│   ├── src/core/              # state machine, scheduler, reconciler, risk, policy, merge-queue
│   ├── src/adapters/tracker/  # v1: 1 adapter (theo dự án thử); github/backlog/linear/todos-md sau
│   ├── src/adapters/agent/    # claude-cli, codex-cli (interface AgentRunner)
│   ├── src/workspace/         # container per slot + clone, bundle transfer, port/db allocation
│   ├── src/context/           # brief builder, handoff validator, crash handoff
│   ├── src/store/             # sqlite
│   └── test/
├── kit/
│   ├── skills/                # orient, plan, execute, evaluate, reflect, meditate, oops, rebase
│   ├── templates/             # AGENTS.md, scripts/verify, Makefile targets, project.yaml
│   ├── lint-scaffolds/        # ví dụ arch rules cho TS/PHP
│   ├── guardrail-paths
│   ├── manifest-fields        # field manifest lấy từ head trong grader tree (§7.3)
│   └── settings/              # claude settings (allow/deny), codex config cho worker
├── lessons/                   # bài học toàn cục (promote từ dự án)
└── projects/                  # registry: <id>.yaml trỏ tới repo (không chứa secret)
```

Interface chính (pseudocode, chưa phải API cuối):
```ts
interface TrackerAdapter {
  listReady(): Promise<RawTicket[]>; get(id: string): Promise<RawTicket>;
  transition(id: string, to: KilnState): Promise<void>;
  comment(id: string, body: string): Promise<void>; linkPr(id: string, url: string): Promise<void>;
}
interface AgentRunner {
  run(input: { cwd: string; brief: string; stage: Stage; schemaPath: string; model: string;
               budgetUsd: number; timeoutMs: number; settingsPath: string;
               env: Record<string, string> /* tường minh, không kế thừa host; process chạy trong container runner hoặc eval của slot (§7.4) */ }): Promise<RunResult>;
  // RunResult: { exitReason, handoff?: Handoff, events, costUsd, sessionId }
}
```
CLI ghim trong image runner: Claude Code 2.1.335, codex-cli 0.173.0:
- Claude: `claude -p --output-format stream-json --verbose --json-schema <JSON inline, không phải path> --permission-mode dontAsk --allowedTools --disallowedTools --settings --setting-sources user --session-id --resume --max-budget-usd --append-system-prompt` (không dùng `--add-dir` tới dossier — H6). `--settings` **gộp** với settings project/user chứ không thay thế (tài liệu settings của Claude Code), nên worker luôn chạy với `--setting-sources user` (HOME sạch của container, §7.4) để **không** nạp `.claude/settings*.json` của repo. Cờ này cũng làm Claude không tự nạp `CLAUDE.md`, rules và skill của repo, nên brief phải bảo agent đọc file `knowledge.index`. Mọi worker chạy thêm `--strict-mcp-config --mcp-config <file MCP của Kiln>` để không nạp `.mcp.json` của repo. **Evaluator** chạy thêm `--bare` (bỏ hooks, keychain, tự dò `CLAUDE.md`), nhận AGENTS.md/skills **bản base** qua brief/`--append-system-prompt`. Theo `claude --help`, ở `--bare` xác thực Anthropic **chỉ** qua `ANTHROPIC_API_KEY` hoặc `apiKeyHelper` trong `--settings` (OAuth/keychain không được đọc) — env allowlist lọc `*_KEY`, nên evaluator dùng `apiKeyHelper` trong file settings của Kiln, helper đọc key do engine truyền vào container eval. Playwright MCP được nạp qua `--mcp-config`.
- Codex: `codex exec -C <dir> -s danger-full-access --json --output-schema <file> --ignore-user-config --ignore-rules`, `codex exec resume`. Kết quả (handoff/verdict) đọc từ **stdout** (event cuối của `--json`), không dùng file `-o` trong container (process khác trong cùng container có thể ghi đè). Codex không có cờ ngân sách và chỉ báo token khi turn kết thúc: engine tính chi phí **sau** run, `timeout` là giới hạn duy nhất trong lúc chạy, nên key OpenAI phải có giới hạn chi tiêu ở phía nhà cung cấp. Luôn giữ `--ignore-user-config`: ở 0.142.4, thiếu cờ này thì `.codex/config.toml` của repo được nạp và MCP trong đó chạy.

---

## 11. Lộ trình 4 tuần + giai đoạn tiếp theo

Hiện trạng xuất phát: **chưa có evaluator nào**, chưa có verify script chuẩn, chưa có orchestrator. Thứ tự build theo nguyên tắc: *một agent làm đúng → tự kiểm chứng → nhiều agent → vận hành liên tục → tự cải thiện*. Orchestrator chỉ nhân bản chất lượng của harness, nên harness đi trước.

### Tuần 1 — Single Agent Harness
**Mục tiêu:** một agent tự hoàn thành một task từ Task Contract, chạy tay bằng `kiln run <task.yaml>`.
| Hạng mục | Chi tiết | Mục spec |
|---|---|---|
| Chuẩn hoá Task Contract | `spec/task.schema.json`, `spec/project.schema.json`; template `project.yaml` | §2, §3 |
| CLAUDE.md + knowledge store | `kit/templates/AGENTS.md` (≤100 dòng, mục lục), `CLAUDE.md → @AGENTS.md`, khung `docs/` (architecture, domain, conventions, decisions, runbooks) | §10 |
| Chuẩn hoá setup/test/verify | `kit/templates/scripts/verify` (V1–V4, ghi `$KILN_EVIDENCE_DIR/verify.json`), Makefile targets `setup/start/healthcheck/test/verify/stop` (`setup` = `setup-install` + `setup-generate`, §7.4) | §2 |
| Handoff + dossier | Task Dossier (engine-owned), `spec/handoff.schema.json`, brief builder, startup ritual trong skill `execute`, **checkpoint commit + crash handoff + WIP commit/push** (cần ngay vì task dài sẽ đứt session) | §5 |
| Plan tối thiểu | `contract.md` từ template (danh sách bước + map AC→cách kiểm) — viết tay hoặc skill `plan` đơn giản; chưa có evaluator duyệt contract | §5.1, §6.1 |
| Skill `execute` | quy trình implement theo contract, ≤K bước/run rồi trả handoff; engine checkpoint-commit | §6.1 |
| Guardrail nền | **GitHub App** cho engine (§7.2: cài cho repo thử nghiệm, quyền tối thiểu, không `Workflows`) + **Spike container** (§7.4) + container runner 1 slot cho agent và lệnh repo, `mirror.git` mount ro, `$KILN_HOME`/`engine.git` chỉ trên host, bundle qua stdout, permission settings worker, `--max-budget-usd` (Claude) / tính chi phí sau run (Codex), timeout, kill switch đơn giản (file cờ) | §7.2 |
| Verify container tối thiểu + store tối thiểu | Container dùng một lần chạy `verify` nhanh trên export sạch của **head** (chưa có grader overlay, thêm ở tuần 2) để §5.5 ghi được bước `done`; SQLite tối thiểu (tasks, runs, events, handoffs, trạng thái push theo ref) + khoá per-task cho H7. Tuần 3 mở rộng store này | §4.7, §5.5, §7.4 |
| Chạy thử | 5–10 ticket thật trên repo thử nghiệm (không dữ liệu khách hàng), task.yaml viết tay | — |

**Tiêu chí thoát:** ≥ 5/10 task tạo được branch có verify pass mà người không phải nhắc thêm prompt; mỗi run có handoff hợp lệ; kill giữa chừng (agent timeout, và cả engine bị kill) → code được WIP-commit + push, run sau tiếp tục đúng từ checkpoint; process nền còn ghi file lúc agent timeout → đã bị kill trước checkpoint; `index.lock` còn sót → checkpoint vẫn thành công; dự án có `healthcheck` gọi vào app vẫn qua được PREPARING; marker trong `.codex/config.toml` của repo không có tác dụng; **agent thử `git push` / `gh pr create` đều fail**; **test nghiệm thu I1, I2, I6, I7, I8 pass** (phần thuộc tuần 1, §7.4); mọi mục Spike tuần 1 (§7.4) có kết quả (pass hoặc phương án thay thế được ghi vào spec); startup ritual (`git log/status/diff`) và secret scan V1 chạy được trong container runner; agent Codex sửa được file trong worktree, không ghi được `mirror.git` hay bất cứ thứ gì của host, và network chỉ ra được allowlist của slot; engine commit checkpoint thành công; commit chạm `.github/workflows/**` không bao giờ được push, và CI trên `kiln/*` không thấy secret (§7.2); test khẳng định mọi lệnh Codex worker có `-s danger-full-access --ignore-user-config --ignore-rules` và không có `--dangerously-*` (thiếu cờ thì `.codex/config.toml` của repo được nạp và có thể nới sandbox — đã tái hiện).

### Tuần 2 — Automated Verification + Evaluator (xây từ đầu)
**Mục tiêu:** agent tự sửa lỗi và được kiểm chứng độc lập, không cần người đọc code.
| Hạng mục | Chi tiết | Mục spec |
|---|---|---|
| Quality gates | Verify V1–V4 bắt buộc; V2 arch rules đầu tiên từ `kit/lint-scaffolds`; diff check (test bị xoá/skip, `eslint-disable`, `@ts-ignore` mới ⇒ luôn tier high; contract cho phép chỉ bỏ auto-reject của evaluator); secret scan; `docs-lint` | §2, §7.2 |
| Toàn vẹn bộ chấm (P10) | verify/config/contract đọc từ base branch; grader tree trong `engine.git`, verify bản base trên checkout riêng | §2 |
| Cách ly evaluator | container eval, checkout riêng, `--bare` + `apiKeyHelper` + `--strict-mcp-config`, không Bash; app chạy trong container chấm dùng một lần, checkout sạch đúng SHA | §6.3, §7.4 |
| Isolation 1 slot | port + DB riêng cho workspace (cần cho evaluator chạy app song song với implementer) | §4.1 |
| **Evaluator Agent (mới hoàn toàn)** | 1) `spec/verdict.schema.json` (accept/reject, pass/fail từng tiêu chí, findings file:line + severity; không có điểm tổng). 2) skill `kit/skills/evaluate/SKILL.md`: checkout riêng của PR SHA, chạy app ở port riêng + Playwright kiểm từng AC, đọc diff, không đọc summary/commit message của implementer, không được sửa code, relaxation check. 3) Engine assert **model khác** implementer. 4) Few-shot calibration: 3–5 ví dụ chấm (1 accept, ≥2 reject có lỗi thật). 5) Evaluator duyệt contract ở stage Plan | §6.3, §5.6 |
| Evaluator dry-run | Bộ đã gán nhãn trước: **5 PR gài lỗi + 5 PR sạch** | §6.3 |
| Vòng Implement ⇄ Verify ⇄ Evaluate | findings → implement lại, `max_attempts=3`, hết → BLOCKED kèm tóm tắt | §6.2 |
| Evidence | `evidence/` (verify.json, screenshots, trace) gắn vào dossier | §5.1 |

**Tiêu chí thoát:** test nghiệm thu **I10, I11** (phần thuộc tuần 2, §7.4) pass; dry-run bắt ≥ 4/5 PR gài lỗi và reject sai ≤ 1/5 PR sạch; ≥ 50% task tự sửa xong sau ≥1 lần verify/evaluate fail; evaluator sửa file trong checkout → bị phát hiện và BLOCKED; test nghiệm thu I5 pass (phần thuộc tuần 2); evaluator `--bare` xác thực được qua `apiKeyHelper` và nạp được Playwright MCP, trình duyệt của nó mở được app khi biến proxy đang đặt; **P10**: PR sửa `scripts/verify` để luôn pass → engine vẫn chạy bản base và fail; PR siết lint làm code hiện có vi phạm → bản branch fail → verify fail; grader tree đúng khi branch xoá config của base và khi branch thêm config mới.

### Tuần 3 — Agent Orchestrator MVP
**Mục tiêu:** tự nhận ticket từ tracker và tạo **Draft PR**, 3 worker song song.
| Hạng mục | Chi tiết | Mục spec |
|---|---|---|
| Tracker adapter | Interface `TrackerAdapter`; **một** adapter đầu tiên theo dự án thử (**Backlog** hoặc GitHub/todos-md); Intake + readiness gate | §4.1, §3 |
| Task state machine | SQLite (`node:sqlite`), bảng tasks/runs/events/handoffs; bảng transition §4.2; chỉ engine chuyển state | §4.2, §4.7 |
| Workspace + ranh giới quyền | Workspace Manager: container runner/eval/DB + network + volume cho mỗi slot, tạo/xoá theo slot, `mirror.git`/`engine.git`, đường bundle, helper truy cập workspace (§7.4); slot port/DB nhả khi task chờ người (AWAIT_HUMAN/BLOCKED) | §4.1 |
| PR-sync tối thiểu | Reconciler phát hiện PR được người merge/đóng → MERGED/CANCELLED (cần cho `depends_on`) | §4.2 |
| 3 worker song song | Scheduler: bỏ qua task có deps chưa thoả (event `merged`, §3), atomic claim + lease **+ heartbeat**, `max_concurrency=3` | §4.3 |
| Draft PR | Finalize tạo Draft PR, body sinh từ dossier (contract, evidence, verdict); idempotent theo `kiln/<task_id>` | §4.3 |

Mode cố định `supervised` (người merge) trong tuần này.
**Tiêu chí thoát:** 10 ticket từ tracker → Draft PR không cần prompt thêm; không PR trùng; không 2 worker cùng 1 task; **test nghiệm thu I3, I4 pass**; ticket sửa `.mcp.json`/`.agents/**` bị chặn ở intake; output test không lọt vào commit; engine tự đóng ticket khi merge **không** làm task bị CANCELLED, còn người đóng ticket → CANCELLED (identity engine tách khỏi người, §7.2); `kiln doctor` báo lỗi khi token là PAT của maintainer; engine crash giữa push và cập nhật SQLite → không BLOCKED; reserve `max_runs` đúng cho mọi vai; sửa ticket trước claim đầu giữ nguyên version.

### Tuần 4 — Recovery & Observability
**Mục tiêu:** vận hành liên tục, ít can thiệp.
| Hạng mục | Chi tiết | Mục spec |
|---|---|---|
| Retry & recovery | Stall timeout 5 phút, backoff, phân loại lỗi → hành động, trần `max_infra_retries`, circuit breaker, Reconciler đầy đủ (ticket huỷ/sửa, revert) | §4.3, §4.4 |
| Chi phí toàn cục | `task_budget_usd`, ngân sách ngày theo dự án, `kiln pause --project` (budget mỗi run đã có từ tuần 1) | §7.2 |
| Dashboard | `kiln status` (terminal) + báo cáo markdown hằng ngày; web dashboard để sau | §9 |
| Đánh giá completion rate | Autonomous completion rate, interventions/task, first-pass verify, evaluator catch rate, cost/task | §9 |

**Tiêu chí thoát:** chạy 24–48h liên tục với 3 worker, không task kẹt quá stall timeout, có báo cáo metric đầu tiên; test Reconciler: sửa ticket đang có PR → PR v1 bị đóng, v2 được tạo; đóng ticket khi task BLOCKED có PR mở → CANCELLED, PR bị đóng; evaluator crash hoặc verdict sai schema → EVALUATING chạy lại, infra+1, attempts không đổi; engine khởi động lại giữa VERIFYING → verify chạy lại; revert prerequisite → dependent đang chạy sang BLOCKED, dependent chưa claim nhận comment `deps-unsatisfiable`; sửa ticket ở MERGED không huỷ task; request changes lúc AWAIT_HUMAN → quay lại implement.

### Sau tuần 4 (tiếp nối, theo bằng chứng)
| Giai đoạn | Nội dung | Tiêu chí |
|---|---|---|
| Learning (tuần 5–6) | skill `reflect`, bảng signals (revert detection, `escaped-defect` label), lesson → lint/test qua PR | ≥ 3 lesson thành cơ chế thật; `reflect` crash hoặc task đã dùng hết `max_runs` → vẫn DONE, không BLOCKED; push branch `-reflect` lần đầu thành công, GitHub xoá branch task sau merge không làm task BLOCKED; sửa ticket ở LEARNING không huỷ task |
| Merge tự động | Risk Classifier + `ratchet-check` + Merge Queue (squash trailer) + trust dial + lấy mẫu sau merge §8.4; `auto` cho 1–2 type low-risk (test-only, docs) sau ≥ 20 PR người duyệt | Test nghiệm thu trước khi bật `auto`: các vế tier và merge queue/rebase của I5, I8, I11 (§7.4) pass; request changes lúc MERGE_QUEUED → huỷ lượt merge, quay lại implement; sửa ticket lúc MERGE_QUEUED → rút khỏi queue; agent rebase bị kill khi mới áp một phần commit → không có gì được push, run sau làm lại từ head khởi đầu của lap và branch đủ commit; rebase sạch rồi required checks quá thời gian, base không đổi → lap sau giữ đúng SHA; sửa chỉ khoảng trắng hoặc chỉ file nhị phân sau approve → patch-id đổi, approve cũ hết hợp lệ; người merge PR khác giữa kiểm tra cuối và merge API → `base_mismatch`, verify lại merge commit, fail thì merge queue dừng và báo người, base có HEAD mới verify pass thì queue tự chạy lại; engine crash ngay sau khi merge API thành công → vẫn kiểm `base_mismatch`; agent rebase `--skip` một commit → bị phát hiện, làm lại; rebase conflict ở hai commit liên tiếp với Codex → hoàn tất, không tốn attempt; PR đổi catalog trong `pnpm-workspace.yaml` → lượt base cài được; v2-có-v1-đã-merge chỉ 1 lượt evaluate khi SHA giữ nguyên (lap 2 với base không đổi giữ nguyên SHA, không `--onto` lại); publish đồng thời từ 2 slot không lỗi; head mới được push (force-with-lease) + chờ checks trước merge; người push tay → BLOCKED, rồi "resume" lúc MERGE_QUEUED → đi VERIFYING → EVALUATING, verdict cũ không được dùng, `sha` khi merge = head mới được accept; request changes → AWAIT_HUMAN trên repo không bật required reviews; người khác (không phải người chặn) approve → task vẫn ở AWAIT_HUMAN, không vào lại queue; head không đổi + required check đỏ trên repo không có branch protection → không merge; người sửa `AGENTS.md` trên PR rồi rebase conflict → BLOCKED, thay đổi không mất; setup fail do registry không truy cập được (ở PREPARING và trước spawn) → đi đường infra; agent bump dependency lên version không tồn tại → agent nhận log setup; supervised v2-có-v1-đã-merge chỉ cần một lần approve khi SHA giữ nguyên; người chặn để lại review `COMMENTED` → vẫn đang chặn; dismiss review chặn → task vào lại queue (cả ở `auto`); supervised: approve bị dismiss sau khi đã vào queue → AWAIT_HUMAN, không merge; approve rồi base đi tiếp hai lần (rebase sạch) → merge không cần approve lại; tracker dùng API key của maintainer, maintainer đóng ticket → CANCELLED; token không đọc được check-runs → `kiln doctor` từ chối; CODEOWNERS bắt buộc + approve của người không phải code owner → task ở AWAIT_HUMAN, không vào lại queue cho tới khi có review mới; job bắt buộc bị skip bằng `if:` → PR vẫn merge; `required_checks` trỏ tới workflow có `paths:` → `kiln doctor` từ chối; approve từ user chỉ có quyền read → task vẫn ở AWAIT_HUMAN, comment của user đó không thành findings; registry sập 2 phút ở PREPARING → đi đường infra, không BLOCKED; registry sập sau khi agent thêm dependency → không trừ attempt của agent; môi trường hỏng tất định ở task mới → tới `oops`; ở `auto`: request changes → agent sửa → AWAIT_HUMAN kèm comment "đã sửa ở <sha>" → người approve → PR được merge; cờ abort + khoá per-task khi Reconciler chen giữa; base đi tiếp → lap mới, vượt `max_merge_laps` → BLOCKED; merge API 405/409; `ac_mismatch`; head merge = head đã accept (hoặc rebase cùng patch-id). Sau đó: 2 tuần `auto`, revert = 0, mẫu không có issue mức cao |
| Đa dự án | dự án thứ 2 khác stack, `meditate` + promote lên `lessons/`/`kit/`, `kiln sync` | 1 lesson promote dùng được ở dự án khác |

Dự án thử nghiệm đầu tiên: repo **không** chứa dữ liệu khách hàng (dự án khách cần `approval` trong `project.yaml`, §7.2).

---

## 12. Dependency đề xuất (CẦN DUYỆT trước khi thêm)
| Package | Lý do | Thay thế không dependency |
|---|---|---|
| `yaml` | parse `project.yaml`, `task.yaml` | dùng JSON thay YAML (kém thân thiện) |
| `ajv` | validate JSON Schema (contract, handoff) | tự viết validator (không khuyến nghị) |
| `@playwright/test` | evaluator/verify V4 — nằm ở **dự án**, không ở engine | — |
| TypeScript toolchain (`typescript`, `tsx` hoặc build) | engine | Node type-stripping (≥22.6) có thể đủ cho v1 |
SQLite dùng `node:sqlite` built-in; `gh` CLI cho GitHub (đã có trên máy).

---

## 13. Rủi ro & câu hỏi mở
1. **Evaluator dễ dãi** (Anthropic ghi nhận) → calibration bằng signal revert; theo dõi evaluator catch rate.
2. **Chi phí** khi chạy evaluator mỗi task → ablation theo type (test-only có thể chỉ cần verify).
3. **Multi-repo ticket** (một ticket chạm nhiều repo) → v1 không hỗ trợ; Intake đánh `needs-clarification` để người tách.
4. **Port/DB isolation** phụ thuộc dự án có `make start` nhận biến môi trường — kit template phải chuẩn hoá điều này.
5. **Ratchet-check** phân biệt siết/nới với cấu hình phức tạp có thể sai → mặc định nghi ngờ (coi là nới).
6. **`node:sqlite`** còn đánh dấu experimental ở một số bản Node → kiểm tra trên Node 24 ở phase 1; fallback cần duyệt dependency.
