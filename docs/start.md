# kiln start: chạy, dừng và xem engine đang làm gì

`kiln start` chạy một tiến trình cho một project: intake, scheduler, vòng chạy task và reconciler cùng nhau (issue #155).

**Trạng thái:** intake (#170) và các cổng của reconciler (#172) đã nối thật. Còn thiếu bước mở PR nháp và tín hiệu dừng agent (#173): một task ở PR_OPEN chưa có PR nháp chờ cho tới khi #173 vào main. Repo phải ở GitHub (`repo.remote`), và `tracker.query.labels`, `tracker.states` (claimed, review, blocked) phải có trong `project.yaml`.

## Chạy

```
kiln start --project <thư mục project> [--home <dir>] [--base <branch>]
```

Thư mục project phải có `.kiln/project.yaml`. Thứ tự khởi động cố định:

1. Kiểm tra cấu hình và key (thiếu key thì thông báo nêu tên biến). `max_concurrency` lớn hơn 3 bị từ chối. Implementer codex chưa được hỗ trợ.
2. Lấy khoá project. Nếu một engine khác hoặc `kiln run` đang giữ, lệnh từ chối và nêu pid và host của người giữ.
3. Khôi phục một lần: engine-wide recovery và các slot còn sót.
4. Reconciler chạy tick đầu tiên.
5. Chỉ sau đó mới dispatch task đầu tiên.

Mỗi 30 giây reconciler chạy một tick. Lỗi của một tick hay một worker không làm tiến trình chết: nó thành một sự kiện (`tick.failed`, `worker.failed`) và một dòng trên stderr, với key đã bị che.

Biến môi trường cho GitHub: `KILN_GITHUB_APP_ID`, `KILN_GITHUB_APP_KEY_FILE`, `KILN_GITHUB_INSTALLATION_ID` và `KILN_GITHUB_APP_LOGIN` (login của App, dạng `<slug>[bot]`: bình luận, đóng ticket và PR của nó là của engine).

Token GitHub: hai token riêng, mỗi token quyền nhỏ nhất. Tracker chỉ có Issues; việc push và mở PR có Contents, Pull requests, Checks, Commit statuses. Xem `docs/setup.md`.

## Dừng

Gửi `SIGTERM` hoặc `SIGINT` (Ctrl-C). Engine không dispatch thêm, báo cho agent đang chạy dừng, đợi tối đa 30 giây (`DEFAULT_STOP_MS`), trả mọi slot, nhả khoá project rồi thoát với **exit 0**. Quá 30 giây có sự kiện `shutdown.late`; slot vẫn được trả. Tín hiệu thứ hai thoát ngay với exit 130.

Nếu tiến trình bị `SIGKILL` hay máy mất điện, cứ chạy `kiln start` lại: lease hết hạn, task đang dở được nhận lại, và không có PR hay agent thứ hai cho cùng một run.

Exit code: 0 dừng sạch; 1 không khởi động được (thông báo nói lý do).

## Xem engine đang làm gì

- `kiln status [--home <dir>]`: ngân sách, breaker, và mục "Engine:" với 5 sự kiện mới nhất của mỗi project (kể cả lý do dispatch đang dừng).
- `kiln pause [--project <id>]` và `kiln resume`: dừng và tiếp tục dispatch khi tiến trình đang chạy, không cần restart. Lý do hiện trong `kiln status`.
- Ngân sách ngày và breaker cũng dừng dispatch theo cách đó. Breaker mở thì: `kiln breaker reset --project <id>`.
- `kiln slots` liệt kê slot bị cách ly (kèm lý do, thời gian); `kiln slots clear <slot> --project <id>` xoá slot theo đúng tên và nhãn, và chỉ bỏ nó khỏi danh sách khi Docker xác nhận không còn gì. Dừng engine của project trước.
- `kiln reverts` và `kiln reverts clear <commit>` cho các revert chờ đã đầy giới hạn. Đối số không phải sha là lỗi.

## Ticket hiện giai đoạn của task (#200)

Engine ghi giai đoạn lên ticket (`claimed`, `review`, `blocked`) và đóng ticket khi PR được merge. Nó chỉ ghi khi giai đoạn đổi, không bao giờ chống lại nhãn mà người đã sửa tay.

- **Nâng cấp từ bản trước #200.** Task đã MERGED trước khi nâng cấp được đánh dấu `done`: engine không động vào ticket của chúng (người có thể đã mở lại). Tick đầu tiên sau khi nâng cấp ghi **một** sự kiện `finding.ticket-phase-before-upgrade` (xem bằng `kiln status`) với danh sách các task đó, lấy từ store, không gọi tracker. Việc của người: mở từng ticket trong danh sách; ticket nào còn mở thì tự đóng. Sự kiện này chỉ ghi một lần.
- **Tracker sập.** `finding.tracker-down` ghi một lần khi ghi lên tracker thất bại (lỗi mạng, 5xx, rate limit, 401), `finding.tracker-up` một lần khi nó trở lại. Trong lúc sập engine chỉ thử một ghi mỗi tick, và tick sau bắt đầu từ sau ticket đã lỗi. Khởi động lại engine lúc tracker còn sập không mất gì: không có dấu `ticket.phase` cho ghi chưa thành công, nên nó thử lại.
- **Một ticket từ chối.** Ticket bị xoá, bị khoá, 403 hay 422 chỉ ảnh hưởng chính nó: `finding.ticket-refused` một lần, rồi engine thử lại thưa dần (2, 4, 8 ... tối đa 64 tick). Các ticket khác không bị chậm. Người sửa ticket (hoặc quyền của App) là đủ, engine tự ghi lại.

## Ticket có hàng nghìn bình luận hoặc sự kiện (#213)

Người lạ trên repo công khai có thể viết bao nhiêu bình luận, hay tạo bao nhiêu sự kiện (nhắc tên, tham chiếu, đăng ký) trên một ticket tuỳ ý. Engine không để việc đó chặn ticket.

- **Bình luận của engine.** Engine tìm dấu của mình từ trang mới nhất lùi về (tối đa 20 request mỗi lần). Sau khi viết hoặc tìm thấy, id của bình luận được lưu trong store và từ đó **không đọc danh sách nữa**. Nếu dấu nằm xa hơn 20 trang so với bình luận mới nhất (hơn 2000 bình luận mới hơn), engine viết lại bình luận: **tối đa hai bình luận giống nhau trong trường hợp xấu nhất**, không bao giờ từ chối vĩnh viễn. Việc của người: xoá bình luận thừa nếu thấy.
- **Lịch sử để tin ticket.** Ticket có ít sự kiện được đọc như trước. Ticket có quá nhiều sự kiện (hơn `maxEventPages` trang) chỉ đọc các sự kiện quyết định (đổi tên, gắn nhãn, bỏ nhãn) từ mới đến cũ qua GraphQL `timelineItems`, dừng khi đã có nhãn `ready` mới nhất và lần đổi tên mới nhất. GraphQL không có `performed_via_github_app`, nên sự kiện có thể cho ta tin (nhãn `ready` mới nhất, các lần đổi tên mới nhất) được đọc lại từ REST: engine tìm sự kiện theo `node_id` (cũng là `id` của GraphQL) bằng tìm nhị phân theo `created_at` trên các trang REST (vài request), rồi xét như ticket ngắn, nên một nhãn do App đặt thay người **không** được tin ở cả hai đường. Không tìm thấy hoặc thấy hai lần thì ticket không được tin. Nếu vẫn không đọc hết, ticket **không được tin** và người được báo một lần kèm lý do.
- **Ai đóng ticket.** Sự kiện `closed` mới nhất được tìm từ trang cuối lùi về. Không tìm thấy trong giới hạn thì kết quả là "không biết" và task không bị huỷ, không bao giờ coi là "người đóng".
