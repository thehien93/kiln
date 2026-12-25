import { countText, itemHtml } from "/render.js";

const list = document.getElementById("list");
const count = document.getElementById("count");

async function refresh() {
  const tasks = await (await fetch("/api/tasks")).json();
  list.innerHTML = tasks.map(itemHtml).join("");
  count.textContent = countText(tasks);
}

document.getElementById("add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("title");
  await fetch("/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: input.value }) });
  input.value = "";
  await refresh();
});

list.addEventListener("click", async (e) => {
  const id = e.target.dataset?.id;
  if (id === undefined) return;
  if (e.target.classList.contains("finish")) await fetch(`/api/tasks/${id}/done`, { method: "POST" });
  if (e.target.classList.contains("remove")) await fetch(`/api/tasks/${id}`, { method: "DELETE" });
  await refresh();
});

refresh();
