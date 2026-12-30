# Third-Party Attribution - face check in photo adding

The "There may be a person in this photo" check (`packages/frontend/lib/personCheck/`)
runs on the organizer's own device and uses:

- **BlazeFace, "back camera" version, by Google MediaPipe**
  (https://github.com/google/mediapipe), Apache License 2.0.
  Files: `packages/frontend/lib/personCheck/model/blazeface-back.json` and `.bin`.
- The TensorFlow.js conversion of that model by **Vladimir Mandic**, copied unchanged
  from the npm package `@vladmandic/human` 3.3.6 (`models/blazeface.json`,
  `models/blazeface.bin`), MIT License, text below. The package itself is not installed.
- `@tensorflow/tfjs-core`, `@tensorflow/tfjs-converter` and
  `@tensorflow/tfjs-backend-wasm` 4.22.0 (npm), Apache License 2.0.

SHA-256 of the model files:

- `blazeface-back.json` cd7bbfc078270572beb39f9e5ae67aadbd50b5e67cff37e6d4f6b3ea39312e5f
- `blazeface-back.bin` dc9a97fdc50bc43216554bdd69aa3e7b9361a519ee7bdd996a2f69a98a6f9b72

Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0

Test pictures in `packages/frontend/lib/__tests__/fixtures/`, scaled down from the
scikit-image sample data: `person-astronaut` (NASA, public domain) and `item-coffee`
(Rachel Michetti, CC0).

```
MIT License

Copyright (c) Vladimir Mandic

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
