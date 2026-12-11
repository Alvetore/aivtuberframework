const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

function findModel(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findModel(file);
      if (nested) return nested;
    } else if (entry.isFile() && /(?:\.model3\.json$|^model\.json$)/i.test(entry.name)) {
      return file;
    }
  }
}

function importModelArchive(archive, root) {
  const zip = new AdmZip(archive);
  fs.mkdirSync(root, { recursive: true });
  // Selecting a file only changes a draft. Never overwrite another selection,
  // including an archive still in use by a different character.
  const folder = fs.mkdtempSync(path.join(root, 'model-'));
  try {
    zip.extractAllTo(folder, false);
    const modelPath = findModel(folder);
    if (!modelPath) throw new Error('В архиве не найден файл *.model3.json или model.json.');
    const config = JSON.parse(fs.readFileSync(modelPath, 'utf8').replace(/^\uFEFF/, ''));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Неверный формат модели.');
    return { ok: true, modelPath, extracted: true, folder, modelName: path.basename(modelPath) };
  } catch (error) {
    fs.rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { importModelArchive };
