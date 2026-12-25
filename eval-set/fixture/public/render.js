export function countText(tasks) {
  const open = tasks.filter((t) => !t.done).length;
  return `${open} open`;
}

export function itemHtml(task) {
  const cls = task.done ? "item done" : "item";
  const button = task.done ? "" : `<button class="finish" data-id="${task.id}">Done</button>`;
  return `<li class="${cls}"><span class="title">${task.title}</span> ${button}<button class="remove" data-id="${task.id}">Delete</button></li>`;
}
