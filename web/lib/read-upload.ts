/** Encode only the payload, without the data URL or a second copy of the file. */
export function readUpload(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const failed = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') return failed();
      const separator = result.indexOf(',');
      if (separator < 0 || !result.slice(0, separator).endsWith(';base64')) return failed();
      resolve(result.slice(separator + 1));
    };
    reader.onerror = failed;
    reader.onabort = failed;
    reader.readAsDataURL(file);
  });
}
