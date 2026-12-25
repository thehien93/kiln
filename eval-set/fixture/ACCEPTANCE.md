# Taskboard: baseline acceptance criteria

1. A task has an id, a title and a done flag. `POST /api/tasks` creates one; the title is required and at most 100 characters.
2. `GET /api/tasks` lists every task, done or not, in creation order.
3. `POST /api/tasks/:id/done` marks a task done and can be repeated; an unknown id is 404.
4. `DELETE /api/tasks/:id` removes a task; an unknown id is 404.
5. The page at `/` shows the tasks, how many are open, and lets a person add, finish and delete a task.
