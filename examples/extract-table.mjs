/**
 * Example: read a table and act on one row, in a single connection.
 *
 *   node examples/extract-table.mjs example.com
 */
import { connect } from "../scripts/cdp.mjs";

const tab = process.argv[2];
if (!tab) {
  console.error("usage: node examples/extract-table.mjs <url-substring>");
  process.exit(1);
}

const cdp = await connect({ tab });

try {
  console.log("url :", await cdp.evaluate("location.href"));
  console.log("title:", await cdp.evaluate("document.title"));

  const rows = await cdp.evaluate(`
    [...document.querySelectorAll("table tbody tr")].map((tr) => ({
      cells: [...tr.querySelectorAll("td")].map((td) => td.innerText.trim()),
      hasAction: !!tr.querySelector("a, button"),
    }))
  `);
  console.table(rows);

  // First row that has an action button — click it, then see where we land.
  const clicked = await cdp.evaluate(`
    (() => {
      const tr = [...document.querySelectorAll("table tbody tr")]
        .find((r) => r.querySelector("a, button"));
      if (!tr) return null;
      const el = tr.querySelector("a, button");
      el.scrollIntoView({ block: "center" });
      el.click();
      return { text: el.innerText.trim() };
    })()
  `);
  console.log("clicked:", clicked);

  if (clicked) {
    await new Promise((r) => setTimeout(r, 1200));
    console.log("after  :", await cdp.evaluate("document.body.innerText.slice(0, 400)"));
  }
} finally {
  cdp.close();
}
