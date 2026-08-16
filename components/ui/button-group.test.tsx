import assert from "node:assert/strict";
import { test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ButtonGroup } from "./button-group";

test("xl container collapse keeps icon-only tabs accessible", () => {
  const html = renderToStaticMarkup(
    <ButtonGroup
      variant="segmented"
      collapseAt="xl"
      items={[{ id: "participants", label: "Participants", icon: <span>icon</span> }]}
    />,
  );

  assert.ok(html.includes("@max-[34rem]:hidden"));
  assert.ok(html.includes('aria-label="Participants"'));
});
