import { MAX_LOGO_CHARS } from '@c2b/schemas';

/** Any picture the browser can read, as a PNG small enough to travel with each document. */
export async function toLogo(file: File): Promise<string> {
  const picture = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be read. Use a PNG or JPG.'); });
  try {
    for (let width = 448; width >= 100; width = Math.round(width * 0.75)) {
      const scale = Math.min(1, width / picture.width, 128 / picture.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(picture.width * scale));
      canvas.height = Math.max(1, Math.round(picture.height * scale));
      canvas.getContext('2d')!.drawImage(picture, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/png');
      if (url.length <= MAX_LOGO_CHARS) return url;
    }
  } finally { picture.close(); }
  throw new Error('This logo is too detailed. Use a simpler picture.');
}
