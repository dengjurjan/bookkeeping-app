# Program pictures

- `icon.svg` is the drawing of the app icon. `icon.png` (1024) is made from it, and `icon.icns` (Mac) and `icon.ico` (Windows) from the PNG:
  `sips` and `iconutil` make the Mac file from the sizes in an `.iconset`; the Windows file holds 16 to 256 pixel PNGs.
- `installer/` holds the disk-image background (Mac) and the sidebar and header (Windows installer, as bottom-up BMP files).
- `electron-builder.yml` points at all of these (`directories.buildResources`, `dmg`, `nsis`).
- `scripts/make-media.cjs` redraws the logo, README banner, GitHub social preview and the installer pictures:
  `node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/make-media.cjs`
  (the Windows BMPs are made from the two PNGs with `sips -s format bmp` and then flipped to bottom-up).
- GitHub's social preview image is `docs/media/social-preview.png`. It is uploaded by hand in the repository's Settings.
