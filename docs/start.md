# kiln start: chạy, dừng và xem engine đang làm gì

`kiln start` chạy một tiến trình cho một project: intake, scheduler, vòng chạy task và reconciler cùng nhau (issue #155).

**Trạng thái:** phần ghép đã có. Ba phần còn phải vào main trước khi nó chạy ticket thật: intake (#167), các cổng của reconciler (#168), bước mở PR nháp (#169). Khi thiếu, lệnh dừng với exit 1 và nói "this build has no intake pass (#167) and no reconciler ports (#168)".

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
