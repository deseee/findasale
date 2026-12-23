const upload = jest.fn((_p: string, _o: any, cb: any) => cb(null, { secure_url: 'https://example.test/a' }));
jest.mock('cloudinary', () => ({ v2: { config: jest.fn(), uploader: { upload } } }));

import { uploadFileToCloudinary } from '../services/video/videoAssembly';

describe('uploadFileToCloudinary', () => {
  it('uploads text cards as images and clips and audio as video', async () => {
    for (const [file, type] of [['card-0.jpg', 'image'], ['card.PNG', 'image'], ['out.mp4', 'video'], ['voice.wav', 'video']]) {
      await uploadFileToCloudinary(file, 'f');
      expect(upload.mock.calls.at(-1)![1]).toMatchObject({ resource_type: type });
    }
  });
});
