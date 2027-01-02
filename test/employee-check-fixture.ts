// Static, synthetic snapshot for cases 06 (build), 12 (edit) and 13 (Trash).
export const demoDirectory = "qa-20261231-demo";
export const demoPage = {
  entry: demoDirectory + "/index.html",
  files: [demoDirectory + "/styles.css"],
  button: "See the details",
  message: "Ready for tomorrow’s demo.",
};
export const demoHtml = `<!doctype html>
<html lang="en">
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Offline demo</title>
<link rel="stylesheet" href="styles.css">
<main>
<h1>Meet the team</h1>
<p>Try a small offline demo.</p>
<button type="button" aria-expanded="false" aria-controls="details">See the details</button>
<p id="details" hidden>Ready for tomorrow’s demo.</p>
</main>
<script>
const control = document.querySelector('button');
const details = document.getElementById('details');
control.addEventListener('click', () => {
  details.hidden = !details.hidden;
  control.setAttribute('aria-expanded', String(!details.hidden));
});
</script>
</html>`;
export const demoCss = `body { font: 1.125rem system-ui; margin: auto; max-width: 42rem; padding: 1.5rem }
button { font: inherit; padding: 0.8em 1em; color: white; background: #305088; border-radius: 0.75em }`;
export const demoReadme =
  "Open index.html offline. Press the button once to show the message and again to hide it.";
export const readmePath = demoDirectory + "/README.md";

export function expectCheckedPage(result: string) {
  expect(JSON.parse(result)).toMatchObject({
    kind: "static_web",
    origin: "offline_https_snapshot",
    build: "assembled",
    engine: expect.stringMatching(/^Chromium /),
    files: 2,
    interactionRequested: true,
    passed: true,
    viewports: [390, 1280].map((width) => ({
      width,
      stylesheets: 1,
      stylesLoaded: true,
      fitsViewport: true,
      accessibleState: true,
      initialHidden: true,
      firstClickVisible: true,
      secondClickHidden: true,
      tabFocus: true,
      enterVisible: true,
      spaceHidden: true,
      rendered: true,
      entryUnchanged: true,
      blockedRequests: 0,
      browserErrors: 0,
      passed: true,
    })),
  });
}
