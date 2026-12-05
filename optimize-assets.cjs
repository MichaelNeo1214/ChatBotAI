// optimize-assets.cjs
const fs = require('fs');
const path = require('path');

let sharp;
try {
  sharp = require('sharp');
} catch {
  console.error('❌ Missing dependency: run `npm install --no-save sharp` first.');
  process.exit(1);
}

// Auto-detect whether static assets live in ./public or project root
const ROOT_DIR = process.cwd();
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const BASE_DIR =
  fs.existsSync(path.join(PUBLIC_DIR, 'icons')) || fs.existsSync(path.join(PUBLIC_DIR, 'vendor'))
    ? PUBLIC_DIR
    : ROOT_DIR;

const ICONS_DIR = path.join(BASE_DIR, 'icons');
const VENDOR_DIR = path.join(BASE_DIR, 'vendor');

function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

async function optimizeIcons() {
  const sourceIcon = path.join(ICONS_DIR, 'icon.jpg');
  if (!fs.existsSync(sourceIcon)) {
    console.log(`⚠️  Skipped icon optimization: ${path.relative(ROOT_DIR, sourceIcon)} not found.`);
    return;
  }

  const originalSize = fs.statSync(sourceIcon).size;
  const backupPath = path.join(ICONS_DIR, 'icon.original.jpg.bak');

  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(sourceIcon, backupPath);
    console.log(`📦 Backed up original to ${path.relative(ROOT_DIR, backupPath)} (${formatKB(originalSize)})`);
  }

  const inputBuffer = fs.readFileSync(backupPath);

  const outputs = [
    { file: 'icon-64.webp', size: 64, format: 'webp', options: { quality: 82 } },
    { file: 'icon-192.webp', size: 192, format: 'webp', options: { quality: 85 } },
    { file: 'icon-512.webp', size: 512, format: 'webp', options: { quality: 85 } },
    { file: 'icon-192.png', size: 192, format: 'png', options: { compressionLevel: 9, palette: true } },
    { file: 'icon-512.png', size: 512, format: 'png', options: { compressionLevel: 9, palette: true } },
    // Overwrite icon.jpg with a lightweight 256x256 fallback so any missed reference stays fast
    { file: 'icon.jpg', size: 256, format: 'jpeg', options: { quality: 80, mozjpeg: true } },
  ];

  console.log('\n🖼️  Optimizing icons...');
  for (const target of outputs) {
    const outPath = path.join(ICONS_DIR, target.file);
    let pipeline = sharp(inputBuffer).resize(target.size, target.size, {
      fit: 'cover',
      withoutEnlargement: true,
    });

    if (target.format === 'webp') pipeline = pipeline.webp(target.options);
    if (target.format === 'png') pipeline = pipeline.png(target.options);
    if (target.format === 'jpeg') pipeline = pipeline.jpeg(target.options);

    await pipeline.toFile(outPath);
    const newSize = fs.statSync(outPath).size;
    console.log(`   ✅ ${path.relative(ROOT_DIR, outPath)} -> ${formatKB(newSize)}`);
  }
}

function walkFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, results);
    } else if (entry.isFile() && /\.(m?js)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripBrokenSourceMaps() {
  console.log('\n🧹 Scanning vendor JS files for broken sourceMappingURL references...');
  const jsFiles = walkFiles(VENDOR_DIR);

  if (jsFiles.length === 0) {
    console.log(`⚠️  No JS files found in ${path.relative(ROOT_DIR, VENDOR_DIR)}.`);
    return;
  }

  const lineMapRegex = /^[ \t]*\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/gm;
  const blockMapRegex = /\/\*[#@]\s*sourceMappingURL=([^\s*'"]+)\s*\*\//g;

  let cleanedCount = 0;

  for (const filePath of jsFiles) {
    const originalContent = fs.readFileSync(filePath, 'utf8');
    let modified = false;
    const removedMaps = [];

    const checkAndReplace = (match, mapRef) => {
      // Preserve valid inline base64/data source maps
      if (mapRef.startsWith('data:')) return match;

      const cleanRef = mapRef.split('?')[0].split('#')[0];
      const mapFullPath = path.resolve(path.dirname(filePath), cleanRef);

      if (!fs.existsSync(mapFullPath)) {
        modified = true;
        removedMaps.push(mapRef);
        return '';
      }
      return match;
    };

    let updatedContent = originalContent.replace(lineMapRegex, checkAndReplace);
    updatedContent = updatedContent.replace(blockMapRegex, checkAndReplace);

    if (modified) {
      // Clean up trailing empty whitespace left by stripped footer comments
      updatedContent = updatedContent.replace(/\s+$/, '\n');
      fs.writeFileSync(filePath, updatedContent, 'utf8');
      cleanedCount++;
      console.log(
        `   ✅ Stripped missing map (${removedMaps.join(', ')}) from ${path.relative(ROOT_DIR, filePath)}`
      );
    }
  }

  if (cleanedCount === 0) {
    console.log('   ✨ All vendor sourceMappingURL references are valid (or already clean).');
  }
}

(async () => {
  try {
    await optimizeIcons();
    stripBrokenSourceMaps();
    console.log('\n🎉 Asset optimization complete. You can delete this script and icon.original.jpg.bak once verified.');
  } catch (err) {
    console.error('\n❌ Script failed:', err);
    process.exit(1);
  }
})();