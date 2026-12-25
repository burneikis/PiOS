// Fills in what the app passed in the query; the app does the rest when a
// pios-desktop: address is opened.
const query = new URLSearchParams(location.search);
const url = document.getElementById("url");
if (url) url.textContent = query.get("url") || "";
const now = document.getElementById("now");
if (now && query.get("url")) now.hidden = false;
const error = document.getElementById("error");
if (error && query.get("error")) {
  error.textContent = query.get("error");
  error.hidden = false;
}
const first = document.getElementById("first");
if (first && query.get("first")) first.hidden = false;
const form = document.getElementById("connect");
if (form) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = document.getElementById("value").value.trim();
    if (value) location.href = "pios-desktop://connect?value=" + encodeURIComponent(value);
  });
}
