"""Writes codes.json: QR codes for ten invented addresses, one of each version from 1 to 10, as two encoders that
share no code with Ledger's draw them at error correction level M.

  openCv     OpenCV's QRCodeEncoder (cv2, byte mode), from Python.
  coreImage  macOS Core Image's CIQRCodeGenerator, through core-image.swift.

Run on macOS with Python 3, the opencv-python module and the Swift command-line tools:

  python3 tests/unit/qr-code-known-good/make.py

Neither tool is a dependency of Ledger: the file this writes is committed, and the unit test reads only the file.
"""

import json
import pathlib
import subprocess
import tempfile

import cv2

here = pathlib.Path(__file__).parent

# Invented: the shape of a reporting link's secret part, never one a Ledger issued.
token = "ledger-report-" + "exampleRidge-surveyHangar_posterLink-notReal"[:43]
assert len(token) == 57

texts = [
    "/report#a",
    "http://ledger.test/report",
    "https://ledger.example/report#abc",
    "https://ledger.example/report#ledger-report-crewRoom",
    "http://localhost:5173/report#" + token[:52],
    "http://ledger-test.localhost/report#" + token,
    "https://ledger.example-ridge-survey.example/report#" + token,
    "https://safety-records.ledger.fictional-valley-power.example/report#" + token,
    "https://ledger.operations.safety.example-ridge-survey-and-inspection.example/report#" + token + "-withMoreThanAnyLinkHas",
    "https://ledger.example/report#" + token + "-" + "andAnAddressAsLongAsTheLargestCodeDrawnHere-" * 2 + "toItsLastCharacter-_.~andOneMore",
]


def open_cv(text):
    params = cv2.QRCodeEncoder_Params()
    params.correction_level = cv2.QRCodeEncoder_CORRECT_LEVEL_M
    params.mode = cv2.QRCodeEncoder_MODE_BYTE
    params.version = 0
    image = cv2.QRCodeEncoder_create(params).encode(text)
    side = image.shape[0]
    border = next(i for i in range(side) if image[i, i] == 0)
    return [
        "".join("#" if image[row, column] == 0 else "." for column in range(border, side - border))
        for row in range(border, side - border)
    ]


with tempfile.NamedTemporaryFile("w", suffix=".json") as file:
    json.dump(texts, file)
    file.flush()
    drawn = subprocess.run(
        ["swift", str(here / "core-image.swift"), file.name], check=True, capture_output=True, text=True
    )
core_image = json.loads(drawn.stdout)

codes = [
    {"text": text, "openCv": open_cv(text), "coreImage": core_image[index]} for index, text in enumerate(texts)
]
(here / "codes.json").write_text(
    json.dumps({"openCvVersion": cv2.__version__, "codes": codes}, indent=2) + "\n"
)
for code in codes:
    print(len(code["text"].encode()), "bytes:", len(code["openCv"]), "and", len(code["coreImage"]), "modules a side")
