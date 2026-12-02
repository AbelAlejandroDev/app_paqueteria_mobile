/**
 * Lo privado que la app deja en disco y se borra al cambiar de cuenta.
 *
 *   - PDFs de los escaneos: components/common/pdf-viewer los baja a
 *     <cache>/item-pdfs/<id>.pdf para pintarlos (pdf.js no puede pedirlos al
 *     almacenamiento del backend). Son documentos del cliente.
 *   - Fotos de las piezas y escaneos: expo-image las guarda en su cache de disco
 *     y de memoria (las URL firmadas caducan, los bytes no).
 *
 * Se llama con cada cambio de ambito de la sesion (lib/session-scope): cierre
 * de sesion, sesion revocada, otra cuenta u otra organizacion. Nada de aqui
 * puede impedir cerrar la sesion: los fallos se tragan.
 *
 * Sin React ni expo arriba: las dependencias se inyectan, para probarlo.
 */
export const PDF_CACHE_DIRECTORY = "item-pdfs";

export async function clearPrivateFiles({ deletePdfDirectory, clearImageDiskCache, clearImageMemoryCache } = {}) {
  const results = await Promise.allSettled([
    Promise.resolve().then(() => deletePdfDirectory?.()),
    Promise.resolve().then(() => clearImageDiskCache?.()),
    Promise.resolve().then(() => clearImageMemoryCache?.()),
  ]);
  return results.map((result) => result.status);
}

/**
 * Si unos bytes son un PDF (empiezan por "%PDF-"). Los PDF que se piden a la
 * API con la sesion se comprueban antes de guardarlos: un error en JSON o una
 * pagina HTML no se deja en la cache como si fuera el documento.
 */
export function looksLikePdf(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length < 5) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}
