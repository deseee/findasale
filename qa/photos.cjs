// Draws five numbered pictures: as stored ones (seed1 to seed5) and as files to upload (photo-1 to photo-5).
const { createRequire } = require('module');
const path = require('path');
const sharp = createRequire(path.resolve('packages/backend/package.json'))('sharp');
module.exports = async () => {
  const colours = ['#7a4b2a', '#2f5d50', '#44507a', '#8a6d1f', '#6b2f4f'];
  for (let i = 1; i <= 5; i++) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900"><rect width="1200" height="900" fill="${colours[i - 1]}"/><text x="600" y="540" font-size="320" font-family="DejaVu Sans, Arial" fill="#fff" text-anchor="middle">${i}</text></svg>`;
    const file = sharp(Buffer.from(svg)).jpeg({ quality: 80 });
    await file.clone().toFile(`qa/out/uploads/seed${i}.jpg`);
    await file.clone().toFile(`qa/out/photo-${i}.jpg`);
  }
};
