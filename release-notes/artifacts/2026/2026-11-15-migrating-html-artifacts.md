---
name: Migrating HTML artifacts
created: 2026-11-15T22:04
---

Update HTML previews that load the old Aside helper, use direct URLs for sibling files or exceed the 16 MiB limit for a single file. The limit applies to the HTML itself, even on self-contained pages.

## Update the page

1. Remove the script tag that loads `/-/assets/iframe-client.js`. Aside now provides `window.aside` before the page runs. Existing `aside.query()` calls can stay.
2. Move the startup JavaScript and CSS from sibling files into inline `<script>` and `<style>` blocks.
3. Keep images and data files in the artifact’s attachment list. Replace direct file URLs with `aside.resource()`. It returns a Blob. For text files, read the Blob with `.text()`.
4. Keep the HTML file and each resource at or below 16 MiB. Move large inline datasets into smaller indexed attachments and load each with `aside.resource()`.

For example, an image previously loaded with `<img src="./chart.png">` can use the following markup.

```html
<img id="chart" alt="Attendance by month">
<script>
  aside.resource("./chart.png").then(file => {
    const url = URL.createObjectURL(file);
    document.getElementById("chart").src = url;
    window.addEventListener("pagehide", () => URL.revokeObjectURL(url), { once: true });
  });
</script>
```

## Verify the preview

Save the updated HTML attachment and reopen it inside Aside. Check that the page has its original styling, the chart appears and any record queries still return the expected data.
