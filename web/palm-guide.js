// Each ## in the opening section starts a column. Each ### in the FAQ starts a disclosure.
function element(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function prose(tag, text, className) {
  const node = element(tag, className);
  // Allow emphasis and button names. All other text stays literal.
  let start = 0;
  for (const match of text.matchAll(/(\*{1,2})([^*]+)\1/g)) {
    const mark = element(match[1] === "**" ? "strong" : "em");
    mark.textContent = match[2];
    node.append(text.slice(start, match.index), mark);
    start = match.index + match[0].length;
  }
  node.append(text.slice(start));
  return node;
}

function renderGuide(markdown) {
  const guide = document.createDocumentFragment();
  const [opening, faq] = markdown.trim().split(/^# /m).slice(1);
  if (!faq) throw new Error("Expected an introduction and FAQ in guide.md");

  const [label, ...columns] = opening.split(/^## /m);
  const about = element("section", "about");
  about.append(prose("p", label.trim(), "eyebrow"));
  for (const column of columns) {
    const [title, ...lines] = column.trim().split("\n");
    const story = element("div", "story");
    story.append(prose("h2", title.trim()));
    for (const paragraph of lines.join("\n").trim().split(/\n\s*\n/)) {
      story.append(prose("p", paragraph));
    }
    about.append(story);
  }
  guide.append(about);

  const intro = element("div", "intro");
  const story = element("div", "story");
  guide.append(intro, story);
  let body = story;
  for (const block of faq.split(/^(#{2,3} .*|> .*)$|\n\s*\n/m)) {
    if (!block?.trim()) continue;
    const text = block.trim();
    if (text.startsWith("### ")) {
      body = element("details");
      body.append(prose("summary", text.slice(4)));
      if (text === "### How it works") body.id = "how-it-works";
      story.append(body);
    } else if (text.startsWith("## ")) {
      intro.append(prose("h2", text.slice(3)));
    } else if (!intro.childElementCount) {
      intro.append(prose("p", text, "eyebrow"));
    } else if (text.startsWith("> ")) {
      body.append(prose("p", text.slice(2), "caution"));
    } else {
      body.append(prose("p", text));
    }
  }
  return guide;
}

class PalmGuide extends HTMLElement {
  async connectedCallback() {
    const link = this.querySelector("a");
    if (!link) return;
    try {
      const response = await fetch(link.href);
      if (!response.ok) throw new Error(`Guide request failed (${response.status})`);
      this.replaceChildren(renderGuide(await response.text()));
      const method = this.querySelector("#how-it-works");
      if (method && location.hash === "#how-it-works") {
        method.open = true;
        method.scrollIntoView();
      }
    } catch (error) {
      // Leave the link to the text available if the component cannot render.
      console.warn(error);
    }
  }
}

customElements.define("palm-guide", PalmGuide);

document.querySelector('nav a[href="#how-it-works"]').addEventListener("click", () => {
  const method = document.getElementById("how-it-works");
  if (method) method.open = true;
});
