import { Platform } from 'react-native';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Directory, File, Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';

export async function prepareEvidenceImage(photo: { uri: string; width: number; height: number }): Promise<string> {
  if (!photo.uri || photo.width <= 0 || photo.height <= 0) throw new Error('Foto inválida. Tente fotografar novamente.');
  const context = ImageManipulator.manipulate(photo.uri);
  try {
    if (Math.max(photo.width, photo.height) > 1600) {
      context.resize(photo.width >= photo.height ? { width: 1600 } : { height: 1600 });
    }
    const image = await context.renderAsync();
    try {
      const result = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.7, base64: Platform.OS === 'web' });
      if (Platform.OS === 'web') {
        if (!result.base64) throw new Error('Não foi possível preparar a foto.');
        return `data:image/jpeg;base64,${result.base64}`;
      }
      // A câmera/manipulador usa cache; a fila offline precisa de um arquivo persistente.
      const directory = new Directory(Paths.document, 'evidence');
      directory.create({ idempotent: true, intermediates: true });
      const destination = new File(directory, `${Crypto.randomUUID()}.jpg`);
      new File(result.uri).copy(destination);
      return destination.uri;
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}
