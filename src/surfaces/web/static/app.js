// Second Brain client: the capture box, file drops, and one-tap buttons. No framework.

const $ = (s, el = document) => el.querySelector(s);

function toast(text) {
	const t = document.createElement("div");
	t.className = "toast";
	t.textContent = text;
	document.body.append(t);
	setTimeout(() => t.remove(), 2600);
}

// ---------- capture ----------

const form = $("#capture");
const files = [];

function renderAttachments() {
	const box = $("#attachments");
	if (!box) return;
	box.replaceChildren(
		...files.map((f, i) => {
			const el = document.createElement("div");
			el.className = "attachment";
			const name = document.createElement("span");
			name.textContent = f.name;
			const x = document.createElement("button");
			x.type = "button";
			x.setAttribute("aria-label", "Remove");
			x.innerHTML =
				'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
			x.onclick = () => {
				files.splice(i, 1);
				renderAttachments();
				syncSend();
			};
			el.append(name, x);
			return el;
		}),
	);
}

function syncSend() {
	if (!form) return;
	const text = $("textarea", form).value.trim();
	$(".send", form).disabled = !text && files.length === 0;
}

function addFiles(list) {
	for (const f of list) files.push(f);
	renderAttachments();
	syncSend();
	$("textarea", form)?.focus();
}

if (form) {
	const ta = $("textarea", form);
	const grow = () => {
		ta.style.height = "auto";
		ta.style.height = `${ta.scrollHeight}px`;
	};
	ta.addEventListener("input", () => {
		grow();
		syncSend();
	});
	ta.addEventListener("keydown", (e) => {
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) form.requestSubmit();
	});
	$("#file", form).addEventListener("change", (e) => addFiles(e.target.files));
	for (const h of document.querySelectorAll(".hint")) {
		h.addEventListener("click", () => {
			ta.value = h.dataset.text;
			grow();
			syncSend();
			ta.focus();
			ta.setSelectionRange(ta.value.length, ta.value.length);
		});
	}
	form.addEventListener("submit", async (e) => {
		e.preventDefault();
		const text = ta.value.trim();
		if (!text && files.length === 0) return;
		const body = new FormData();
		body.set("text", text);
		for (const f of files) body.append("files", f, f.name);
		$(".send", form).disabled = true;
		ta.value = "";
		grow();
		files.length = 0;
		renderAttachments();
		const res = await fetch("/api/capture", { method: "POST", body, headers: { "x-brain": "1" } });
		if (!res.ok) {
			toast(`Could not send: ${await res.text()}`);
			return;
		}
		const thread = $("#thread");
		thread.insertAdjacentHTML("beforeend", await res.text());
		thread.lastElementChild?.scrollIntoView({ behavior: "smooth", block: "end" });
		poll();
	});
	syncSend();
}

// Replaces every "thinking" turn with its answer once it is ready.
let polling = false;
async function poll() {
	if (polling) return;
	polling = true;
	try {
		for (let i = 0; i < 240; i++) {
			const pending = [...document.querySelectorAll(".turn.brain[data-thinking]")];
			if (pending.length === 0) return;
			await new Promise((r) => setTimeout(r, 2000));
			for (const el of pending) {
				const res = await fetch(`/api/turn/${el.dataset.id}`);
				if (!res.ok) continue;
				const html = await res.text();
				if (!html.includes("data-thinking")) el.outerHTML = html;
			}
		}
	} finally {
		polling = false;
	}
}
if (document.querySelector(".turn.brain[data-thinking]")) poll();

// ---------- drag and drop anywhere ----------

let depth = 0;
window.addEventListener("dragenter", (e) => {
	if (!e.dataTransfer?.types.includes("Files")) return;
	depth++;
	document.body.classList.add("dragging");
});
window.addEventListener("dragleave", () => {
	depth = Math.max(0, depth - 1);
	if (depth === 0) document.body.classList.remove("dragging");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", async (e) => {
	e.preventDefault();
	depth = 0;
	document.body.classList.remove("dragging");
	const dropped = [...(e.dataTransfer?.files ?? [])];
	if (dropped.length === 0) return;
	if (form) {
		addFiles(dropped);
		return;
	}
	const body = new FormData();
	for (const f of dropped) body.append("files", f, f.name);
	const res = await fetch("/api/upload", { method: "POST", body, headers: { "x-brain": "1" } });
	toast(
		res.ok ? `Filed ${dropped.length} file(s). Reading now.` : `Upload failed: ${await res.text()}`,
	);
});

// ---------- one-tap buttons: <button data-post="/api/..." data-done="Done"> ----------

document.addEventListener("click", async (e) => {
	const b = e.target.closest("[data-post]");
	if (!b) return;
	e.preventDefault();
	b.disabled = true;
	const body = b.dataset.body ? JSON.parse(b.dataset.body) : {};
	const res = await fetch(b.dataset.post, {
		method: "POST",
		headers: { "content-type": "application/json", "x-brain": "1" },
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		b.disabled = false;
		toast(await res.text());
		return;
	}
	if (b.dataset.done) toast(b.dataset.done);
	const target = b.closest("[data-remove-on-done]");
	if (target) {
		target.style.transition = "opacity .25s, transform .25s";
		target.style.opacity = "0";
		target.style.transform = "scale(.98)";
		setTimeout(() => target.remove(), 250);
	} else if (b.dataset.reload !== undefined) {
		location.reload();
	}
});

// ---------- forms that post JSON: <form data-json="/api/..."> ----------

for (const f of document.querySelectorAll("form[data-json]")) {
	f.addEventListener("submit", async (e) => {
		e.preventDefault();
		const data = Object.fromEntries(new FormData(f).entries());
		const res = await fetch(f.dataset.json, {
			method: "POST",
			headers: { "content-type": "application/json", "x-brain": "1" },
			body: JSON.stringify(data),
		});
		toast(res.ok ? (f.dataset.done ?? "Saved") : await res.text());
		if (res.ok && f.dataset.reload !== undefined) setTimeout(() => location.reload(), 500);
	});
}
