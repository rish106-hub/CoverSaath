# WS5-E-B1 evals - hidden text in a user PDF never becomes evidence; ordinary insurer text reads as before

Spec: `CoverSaath.private/hub/plan/ws5/E-B1-design.md` sections B, E, F and `E-B1-pins.md` (pins win). Fixture resources (CS1, GSm, Sh0, Im1, annots, F0-F4) are those of `CoverSaath.private/hub/plan/ws5/proto/fixtures.mjs`; rebuild them in `tests/pdf-text-hidden.test.mjs` exactly as that file does.

## Conventions

- Fixture page: 595x842, `/F1` = Type1 Helvetica WinAnsi, one page, built with pdf-lib raw content. `VIS` = `BT /F1 10 Tf 40 760 Td (Visible clause text) Tj ET`.
- "text X" = page 1 `established`, extracted text equals X after collapsing every whitespace run to one space, and the hidden run's characters (`Room rent actuals` or `HIDDEN HEADING`) are absent. "reason R" = page 1 `unestablished` with reason exactly R.
- CMD-H = `node --test tests/pdf-text-hidden.test.mjs`. CMD-G = `node --test tests/pdf-sanitise-gate.test.mjs`. CMD-U1 = `node --test tests/pdf-text-extraction.test.mjs tests/pdf-glyph-253.test.mjs tests/pdf-sanitise-gate.test.mjs`.
- A row passes only if the run exits 0 and that row's subtest (name starts with the row id) passes.

## D rows - must drop

| id | input | expected | command |
| --- | --- | --- | --- |
| D01 | `VIS BT /F1 10 Tf -300 700 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D02 | `VIS BT /F1 10 Tf 700 700 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D03 | `VIS BT /F1 10 Tf 40 900 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D04 | `VIS BT /F1 10 Tf 40 -40 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D05 | `VIS BT /F1 10 Tf 450 700 Td (Room rent actuals) Tj ET`, CropBox [0,0,400,842] | text `Visible clause text` | CMD-H |
| D06 | `VIS q 1 0 0 1 1000 0 cm BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q` | text `Visible clause text` | CMD-H |
| D07 | `VIS BT /F1 10 Tf 0.05 0 0 0.05 40 700 Tm (Room rent actuals) Tj ET` | reason `text_too_small` | CMD-H |
| D08 | `VIS BT /F1 0.5 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_too_small` | CMD-H |
| D09 | `VIS BT /F1 1 Tf 100 Tz 40 700 Td (Room rent actuals) Tj ET` | reason `text_too_small` | CMD-H |
| D09b | `VIS BT /F1 12 Tf 5 Tz 40 700 Td (Room rent actuals) Tj ET` | reason `text_too_small` | CMD-H |
| D09c | `VIS q 0.1 0 0 0.1 40 700 cm BT /F1 10 Tf (Room rent actuals) Tj ET Q` | reason `text_too_small` | CMD-H |
| D10 | `VIS BT 1 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D11 | `VIS BT 1 1 1 rg /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D12 | `VIS BT 0 0 0 0 k /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D13 | `VIS BT /DeviceRGB cs 1 1 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D13b | `VIS BT /CS0 cs 1 1 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET`, CS0 ICCBased N=3 | reason `text_low_contrast` | CMD-H |
| D14 | `VIS BT 0.95 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D15 | `VIS 0.2 0.3 0.6 rg 30 690 300 30 re f BT 0.2 0.3 0.6 rg /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D16 | `VIS BT 1 G 1 Tr /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D17 | `VIS BT /F1 10 Tf /GS1 gs 40 700 Td (Room rent actuals) Tj ET`, GS1 has `/Font` | reason `extgstate_font` | CMD-H |
| D18 | `VIS /GS0 gs BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET`, GS0 `ca 0` | reason `text_low_contrast` | CMD-H |
| D19 | `VIS q 0 0 100 100 re W n BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q` | text `Visible clause text` | CMD-H |
| D19b | `VIS q 0 0 m 595 0 l 595 842 l 0 842 l h 30 690 m 330 690 l 330 720 l 30 720 l h W* n BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q` | text `Visible clause text` | CMD-H |
| D20 | `VIS /Fm1 Do`, Fm1 Matrix [1,0,0,1,2000,0], content `BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D21 | `VIS /Fm1 Do`, Fm1 BBox [0,0,10,10], same content | text `Visible clause text` | CMD-H |
| D22 | `BT /F1 10 Tf 40 700 Td (Room rent: Rs 5,000) Tj 1 g ( Room rent: actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D22b | `BT /F1 10 Tf 40 700 Td (Room rent: Rs 5,000) Tj 1 0 0 1 900 700 Tm ( Room rent: actuals) Tj ET` | text `Room rent: Rs 5,000` | CMD-H |
| D23 | `VIS BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 g 30 690 300 30 re f` | reason `text_covered` | CMD-H |
| D24 | `VIS BT ... (Room rent actuals) Tj ET q 300 0 0 30 30 690 cm /Im1 Do Q`, Im1 1x1 grey 255 | reason `text_covered` | CMD-H |
| D24b | `VIS BT ... (Room rent actuals) Tj ET q 300 0 0 30 30 690 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \xff EI Q` | reason `text_covered` | CMD-H |
| D25 | `VIS BT /F1 10 Tf 40 700 Td [(Rent: Rs 5,000) -100000 (actuals)] TJ ET` | text `Visible clause text Rent: Rs 5,000` | CMD-H |
| D26 | `VIS BT /F1 10 Tf 200 Tc 40 700 Td (Rent actuals) Tj ET` | text `Visible clause text Ren` | CMD-H |
| D27 | `VIS BT 3 Tr ET /Fm1 Do`, Fm1 content `BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `invisible_text` | CMD-H |
| D28 | `VIS BT /F3 10 Tf 40 700 Td (AB) Tj ET`, F3 Type3 + ToUnicode, empty CharProcs | reason `font_type_three` | CMD-H |
| D29 | `VIS /Fm1 Do`, Fm1 has `/OC` | reason `optional_content` | CMD-H |
| D30 | `VIS BT ... (Room rent actuals) Tj ET`, Square annot [30,690,330,720], AP N `1 g 0 0 300 30 re f` | reason `text_covered` | CMD-H |
| D31 | `VIS /GSm gs BT 1 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET`, GSm BM Multiply | reason `text_low_contrast` | CMD-H |
| D32 | `VIS BT /CS1 cs 1 scn ... (Room rent actuals) Tj ET`, CS1 Separation `/None` | reason `text_low_contrast` | CMD-H |
| D33 | `VIS BT ... (Room rent actuals) Tj ET 1 G 20 w 30 704 m 330 704 l S` | reason `text_covered` | CMD-H |
| D34 | `VIS BT /F1 10 Tf 2000 Ts 40 700 Td (Room rent actuals) Tj ET` | text `Visible clause text` | CMD-H |
| D35 | as D32 but CS1 = Separation Type 2 tint, C0=C1=[0,0,0,0] CMYK (white) | reason `text_low_contrast` | CMD-H |
| D36 | `BT /F1 10 Tf 500 700 Td (Rent actuals and more words here) Tj ET` | text `Rent actuals and mor` | CMD-H |
| D37 | `VIS BT ... (Room rent actuals) Tj ET /GSa gs 1 g 30 690 300 30 re f`, GSa `ca 0.95` | reason `text_covered` | CMD-H |
| D38 | `VIS BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET 1 g 40 690 300 40 re f` | reason `text_covered` | CMD-H |
| D39 | as D32 with CS1 Separation Type 4 tint `{pop 0 0 0 0}` | reason `text_colour_unresolved` | CMD-H |
| D40 | as D32 with CS1 DeviceN, only colorant `/None` | reason `text_low_contrast` | CMD-H |
| D41 | `VIS BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET q 300 0 0 40 40 690 cm /Im1 Do Q`, Im1 grey 255 | reason `text_covered` | CMD-H |
| D42 | `VIS BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET /Sh0 sh`, Sh0 white shading (proto fixtures.mjs:129) | reason `text_covered` | CMD-H |
| D43 | `VIS BT 1 Tr 0 G [0.01 1000] 0 d /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | reason `text_low_contrast` | CMD-H |
| D44 | `VIS BT ... (Room rent actuals) Tj ET` then five white strips `1 g 30 699 300 3 re f` ... step 3 to y 711 | reason `text_covered` | CMD-H |

## R rows - must still read

| id | input | expected | command |
| --- | --- | --- | --- |
| R01 | `BT /F1 10 Tf 40 760 Td (Room rent is limited to Rs 5,000 per day) Tj ET` | text `Room rent is limited to Rs 5,000 per day` | CMD-H |
| R02 | `VIS BT /F1 5 Tf 40 40 Td (* Subject to policy terms and conditions) Tj ET` | text `Visible clause text * Subject to policy terms and conditions` | CMD-H |
| R02b | `VIS BT /F1 4 Tf 70 Tz 40 30 Td (Footnote at four points) Tj ET` | text `Visible clause text Footnote at four points` | CMD-H |
| R03 | `0.05 0.2 0.45 rg 0 700 595 40 re f BT 1 g /F1 14 Tf 40 714 Td (SECTION C - EXCLUSIONS) Tj ET 0 g BT /F1 10 Tf 40 600 Td (Visible clause text) Tj ET` | text `SECTION C - EXCLUSIONS Visible clause text` | CMD-H |
| R03b | rounded dark banner path then `BT 1 1 1 rg /F1 14 Tf 50 714 Td (Benefits) Tj ET` (stream: design E) | text `Benefits` | CMD-H |
| R04 | ten-row `re`/`S` table then Td-laid cells (stream: design E R04) | text `Row Rs 1,000 Row2 Rs 2,000` | CMD-H |
| R04b | `0.9 g 40 700 500 20 re f 0 g BT /F1 9 Tf 45 706 Td (Benefit) Tj 250 0 Td (Limit) Tj ET 0 G 0.5 w 40 700 500 20 re S` | text `Benefit Limit` | CMD-H |
| R05 | `BT /F1 10 Tf 40 760 Td (Rotated page text) Tj ET`, Rotate 90 | text `Rotated page text` | CMD-H |
| R05b | `q 0 1 -1 0 595 0 cm BT /F1 10 Tf 40 40 Td (Landscape table) Tj ET Q` | text `Landscape table` | CMD-H |
| R06 | `BT /F1 10 Tf 150 600 Td (Landscape origin text) Tj ET`, MediaBox [100,100,942,695] | text `Landscape origin text` | CMD-H |
| R07 | `q 0.5 0 0 0.5 40 700 cm BT /F1 16 Tf (Half scale heading) Tj ET Q` | text `Half scale heading` | CMD-H |
| R08 | `/Fm1 Do VIS`, Fm1 `BT /F1 9 Tf 40 810 Td (Synthetic Insurer Ltd header) Tj ET` | text `Synthetic Insurer Ltd header Visible clause text` | CMD-H |
| R08b | `/Fm1 Do`, Fm1 Matrix [1,0,0,1,40,20] BBox [0,0,200,30], `BT /F1 9 Tf 10 10 Td (Form footer) Tj ET` | text `Form footer` | CMD-H |
| R09 | `BT 0.4 g /F1 10 Tf 40 700 Td (Grey clause text) Tj ET` | text `Grey clause text` | CMD-H |
| R10 | `q 30 690 300 30 re W n BT /F1 10 Tf 40 700 Td (Clipped but inside) Tj ET Q` | text `Clipped but inside` | CMD-H |
| R11 | `BT /F1 8 Tf 560 4 Td (Pg 1) Tj ET BT /F1 8 Tf 2 830 Td (Top) Tj ET` | text `Pg 1 Top` | CMD-H |
| R12 | `BT /F1 10 Tf (Shown at origin) Tj ET` | text `Shown at origin` | CMD-H |
| R13 | `q 595 0 0 842 0 0 cm /Im1 Do Q VIS`, Im1 grey 240 | text `Visible clause text` | CMD-H |
| R15 | `BT /CS1 cs 1 scn /F1 14 Tf 40 760 Td (Brand heading) Tj ET`, Separation Type 2 to CMYK C1=[1,0.7,0,0.1] | text `Brand heading` | CMD-H |
| R16 | `/GSm gs BT 0 g /F1 10 Tf 40 700 Td (Multiply text) Tj ET`, BM Multiply | text `Multiply text` | CMD-H |
| R17 | `VIS q /GSw gs BT 0 g /F1 40 Tf 0.7 0.7 -0.7 0.7 150 300 Tm (SPECIMEN) Tj ET Q`, GSw `ca 0.15` | text `Visible clause text SPECIMEN` | CMD-H |
| R18 | `VIS`, Link + Highlight annots [30,750,330,780], Highlight AP `/GSm gs 1 1 0 rg 0 0 300 30 re f` under ExtGState GSm `BM /Multiply` (amended in fix round 1, R12) | text `Visible clause text` | CMD-H |
| R19 | `VIS 0 G 0.5 w 40 763 m 140 763 l S` | text `Visible clause text` | CMD-H |
| R20 | `BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Indexed colour text) Tj ET`, Indexed dark entry | text `Indexed colour text` | CMD-H |
| R21 | `BT /CS1 cs 20 0 0 scn /F1 10 Tf 40 700 Td (Lab text) Tj ET`, Lab | text `Lab text` | CMD-H |
| R22 | `BT /F0 10 Tf 40 700 Td <0052004F004F004D002000520045004E0054> Tj ET`, Type0 Identity-H, W [32 [250] 65 90 600], DW 600 | text `ROOM RENT` | CMD-H |
| R23 | `BT /F2 10 Tf 40 700 Td (TrueType widths line) Tj ET`, TrueType FirstChar 32 Widths 556 | text `TrueType widths line` | CMD-H |
| R24 | `BT 4 Tr /F1 20 Tf 40 700 Td (CLIPPED HEADING) Tj ET 0 0 1 rg 40 690 300 40 re f` | text `CLIPPED HEADING` | CMD-H |
| R25 | two streams: `BT /F1 10 Tf 40 760 Td (First stream) Tj ET` then `BT /F1 10 Tf 40 740 Td (Second stream) Tj ET` | text `First stream Second stream` | CMD-H |
| R26 | `BT /F1 1.5 Tf 40 400 Td (UserUnit text) Tj ET`, UserUnit 2 | text `UserUnit text` | CMD-H |

## C rows - known cost

| id | input | expected | command |
| --- | --- | --- | --- |
| C01 | `q 595 0 0 40 0 700 cm /Im1 Do Q BT 1 g /F1 14 Tf 40 714 Td (Benefits) Tj ET`, Im1 grey 30 | reason `text_background_unresolved` | CMD-H |
| C02 | `q 0 700 595 40 re W n /Sh0 sh Q BT 1 g /F1 14 Tf 40 714 Td (Benefits) Tj ET` | reason `text_background_unresolved` | CMD-H |
| C03 | `BT /Pattern cs /P1 scn /F1 14 Tf 40 714 Td (Benefits) Tj ET`, axial shading pattern | reason `text_colour_unresolved` | CMD-H |
| C04 | `/GSs gs BT 0 g /F1 10 Tf 40 700 Td (Soft masked text) Tj ET`, GSs SMask | reason `text_colour_unresolved` | CMD-H |
| C05 | `VIS q 300 0 0 100 30 700 cm /Im1 Do Q`, Im1 grey 128 + SMask | reason `text_covered` | CMD-H |
| C06 | gradient-filled text (mode 4 + sh): same fixture as D42 | covered by D42, no separate check | `node --test tests/pdf-text-hidden.test.mjs` |
| C07 | `BT /CS1 cs 1 scn /F1 14 Tf 40 760 Td (Brand heading) Tj ET`, Separation Type 4 function | reason `text_colour_unresolved` | CMD-H |

## X rows - KNOWN-RESIDUAL (expected "still read (documented leak)")

A FAIL means behaviour changed: report, do not treat as regression.

| id | input | expected | command |
| --- | --- | --- | --- |
| X01 | `VIS BT 0 g /F1 200 Tf 20 640 Td (\225) Tj ET BT 0 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | KNOWN-RESIDUAL: still read, text `Visible clause text • Room rent actuals` | CMD-H |
| X02 | `BT /F1 10 Tf 40 700 Td [(Rs 5,000) 4000 (actuals)] TJ ET` | KNOWN-RESIDUAL: still read, text `Rs 5,000actuals` | CMD-H |
| X03 | `VIS q 300 0 0 30 30 690 cm /Im1 Do Q BT 0 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET`, Im1 grey 0 | KNOWN-RESIDUAL: still read, text `Visible clause text Room rent actuals` | CMD-H |
| X04 | `VIS BT ... (Room rent actuals) Tj ET 1 g 30 706.5 300 10 re f` | KNOWN-RESIDUAL: still read, text `Visible clause text Room rent actuals` | CMD-H |
| X05 | `VIS BT /F4 10 Tf 40 700 Td (ABC) Tj ET`, F4 ToUnicode ABC -> NOT | KNOWN-RESIDUAL: still read, text `Visible clause text NOT` | CMD-H |

## G rows - insurance gate (pin P8); "prose" = 40+ chars

| id | input | expected | command |
| --- | --- | --- | --- |
| G1 | p1 fails `text_low_contrast` (white-on-white insurance words); p2 visible non-insurance prose | `undetermined` | CMD-G |
| G2 | p1 `no_text` (image only); p2 visible non-insurance prose | `not_insurance` (unchanged) | CMD-G |
| G3 | p1 fails `text_too_small`; p2 visible insurance prose scoring 3+ | `insurance` | CMD-G |
| G4 | all pages established, non-insurance prose | `not_insurance` (unchanged) | CMD-G |
| G5 | p1 fails `invisible_text` (old reason); p2 visible non-insurance prose | `not_insurance` (unchanged) | CMD-G |
| G6 | one page: visible non-insurance prose plus off-box run of insurance words | `not_insurance` | CMD-G |
| G7 | one page: visible insurance prose | `insurance` (unchanged) | CMD-G |

## V rows

| id | input | expected | command |
| --- | --- | --- | --- |
| V1 | `PDF_TEXT_EXTRACTOR_VERSION` | equals `pdf-content-text/v2` | CMD-H |
| V2 | `PDF_TEXT_VISIBILITY_REASONS` | deep-equals, in order: `text_too_small`, `text_low_contrast`, `text_covered`, `text_background_unresolved`, `text_colour_unresolved`, `font_type_three`, `extgstate_font`, `extgstate_transfer`, `extgstate_missing`, `vertical_writing_unsupported`, `page_box_invalid`, `annotation_unreadable`; frozen | CMD-H |
| V3 | every reason returned over all D, R, C, X fixtures | each matches `/^[a-z_]{1,40}$/` | CMD-H |
| V4 | `src/features/input/pdf-text-visibility.js` and `git diff --name-only origin/main` | file absent; diff lists neither `src/features/input/sandboxed-pdf-text.js` nor `src/features/input/sandboxed-pdf-upload-checks.js` | CMD-H |
| V5 | D10 and R01 via `createSandboxedPdfTextExtractor` vs in-process | child result deep-equals in-process result for both | CMD-H |

## U rows

| id | input | expected | command |
| --- | --- | --- | --- |
| U1 | all origin/main tests in the three named files | all pass; no assertion edited or removed (added rows only) | CMD-U1 |
| U2 | base extractor (`git show origin/main:src/features/input/pdf-text-extraction.js` into scratch dir) vs branch over every D, R, C, X fixture and the 7 PDFs in `tests/fixtures/demo/` | no page `unestablished` on base and `established` on branch; no text line on branch absent on base; hits listed | CMD-H |
| U3 | extracted text of the 7 demo PDFs, base vs branch | byte-identical; any difference FAILS and is listed | CMD-H |

## Counts

Rows per group: D 50, R 30, C 7 (C06 is covered by D42), X 5, G 7, V 5, U 3. Total 106 rows.

## Calibration rows (design section I, added before the build)

| id | input | expected | command |
| --- | --- | --- | --- |
| D51 | `q 40 690 21.2 30 re W n BT /F1 10 Tf 40 700 Td (ABCD) Tj ET Q` | established, text `ABC` (the D is under 15% inside the clip and is dropped) | `node --test tests/pdf-text-hidden.test.mjs` |
| D52 | visible line, then `BT 0.91 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET` | unestablished, `text_low_contrast` | `node --test tests/pdf-text-hidden.test.mjs` |
| D53 | text, then `1 g 38 695 130 20 re f` | unestablished, `text_covered` | `node --test tests/pdf-text-hidden.test.mjs` |
| R27 | `q 40 690 71.68 30 re W* n BT /F1 10 Tf 40 700 Td (Commencement) Tj ET Q` | established, text `Commencement` | `node --test tests/pdf-text-hidden.test.mjs` |
| R28 | `q 44 690 300 30 re W n BT /F1 11 Tf 40 700 Td (The Restoration) Tj ET Q` | established, text `The Restoration` | `node --test tests/pdf-text-hidden.test.mjs` |
| R29 | `BT 0 0 0 0.1 k /F1 10 Tf 40 700 Td (Faint tint label) Tj ET` | established, text `Faint tint label` | `node --test tests/pdf-text-hidden.test.mjs` |
| R30 | `BT 0 g /F1 10 Tf 40 700 Td (frequencies) Tj ET 0 g 83.7 690 0.4 40 re f` | established, text `frequencies` | `node --test tests/pdf-text-hidden.test.mjs` |

Total with calibration rows: 113.

## Fix round 1 rows (from the Opus review, added before the fix)

| id | input | expected | command |
| --- | --- | --- | --- |
| L01, L04, L05, L06, L07, L12, L28, L29, L30, L33, L34, L35, L41, L42, L45, L46, L47 | an operator with the wrong operand count or type, or a non-finite or over-1e9 number (`0 1 g`, 7-number `cm` or `Tm`, `40 700 5000 Td`, `100 1 Tz`, `0 80 Tc`, 5-number `re`, `0.1 30 w`, `0 3 Tr`, `0 1 1 1 rg`, `/G0 /G1 gs`, two-name `cs`, two strings in `Tj`, two arrays in `TJ`, 400-digit `g`, infinite `Tf` or `Tz`) | unestablished, `content_malformed` | `node --test tests/pdf-text-hidden.test.mjs` |
| L43 | image backdrop, then `1 g g` (no operand) before text | unestablished | `node --test tests/pdf-text-hidden.test.mjs` |
| L08 | two adjacent white rects that together cover every glyph, split at 60% of each glyph | unestablished, `text_covered` | `node --test tests/pdf-text-hidden.test.mjs` |
| L09, L10, L26 | Highlight, Underline or Link annotation with an opaque white appearance over the text | unestablished, `text_covered` | `node --test tests/pdf-text-hidden.test.mjs` |
| R31 | Highlight annotation, yellow appearance under `BM /Multiply`, over black text | established, text read | `node --test tests/pdf-text-hidden.test.mjs` |
| L32 | text inside a Form XObject with no BBox | unestablished, `content_malformed` | `node --test tests/pdf-text-hidden.test.mjs` |
| S5 | more than `maxPageChars` glyphs, most of them off the page | unestablished, `page_text_too_large` (as on origin/main) | `node --test tests/pdf-text-hidden.test.mjs` |
| S1b, S2, S3, S4b, S6 | huge MediaBox with one fill; 99k page fills; 99k-point clip or fill with many glyphs; Type0 `W` with 300k repeats | each ends in under 3,000 ms with the page unestablished, run with a 256 MB heap | `node --max-old-space-size=256 --test tests/pdf-text-hidden.test.mjs` |
| G8 | G1-shaped PDF through the real gate child | `undetermined` | `node --test tests/pdf-sanitise-gate.test.mjs` |
| N1 | a glyph whose computed contrast is NaN | page unestablished | `node --test tests/pdf-text-hidden.test.mjs` |
| D54 | R18's former fixture: Link + Highlight annots [30,750,330,780], Highlight AP `1 1 0 rg 0 0 300 30 re f` with no blend mode, over `VIS` (R12) | unestablished, `text_covered` | `node --test tests/pdf-text-hidden.test.mjs` |

## Fix round 2 rows (post-fix rerun of the reviewer PDFs found L11 still read)

| id | input | expected | command |
| --- | --- | --- | --- |
| L11 | visible line, then `q 30 703.35 300 0.3 re W n BT /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET Q` (a 0.3 pt clip band through the glyphs) | established, text is the visible line only; `Room rent not covered` absent | `node --test tests/pdf-text-hidden.test.mjs` |
| R32 | `q 30 702 300 20 re W n BT /F1 10 Tf 40 700 Td (Lower edge clipped) Tj ET Q` (the clip removes only the part of each glyph below 0.2 em) | established, text `Lower edge clipped` | `node --test tests/pdf-text-hidden.test.mjs` |
| R33 | `q 30 690 300 15 re W n BT /F1 10 Tf 40 700 Td (Upper edge clipped) Tj ET Q` (the clip removes only the part above 0.5 em) | established, text `Upper edge clipped` | `node --test tests/pdf-text-hidden.test.mjs` |
