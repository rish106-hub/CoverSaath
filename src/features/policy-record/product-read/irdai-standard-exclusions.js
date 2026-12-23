// IRDAI standard exclusion wordings (W3e allow-list). Data only: the matcher lives in irdai-standard-match.js.
//
// Source: IRDAI "Guidelines on Standardization of Exclusions in Health Insurance Contracts",
// circular IRDAI/HLT/REG/CIR/177/09/2019 dated 27 Sep 2019, Chapter III (scanned pages 6 to 9).
// Fetched 2026-12-22 (sha256 933fc51a9a2d749d1c69ba64df94c70696270aa585c0295e5f2d758b5fb8fe4c).
// Transcribed from the page images and re-checked against them for W3e, keeping the regulator's own spelling and case
// ("heath hydros", "Type2", "Treatment for, Alcoholism").
// FOR LEGAL REVIEW: regulator text committed as an allow-list source; a match against it backs a cited note only, never a verdict.
//
// Each entry also carries its circular id (source), year and the legal-review marker, added once in the freeze map below.
//
// Each entry: name (the printed exclusion name, '' when the guidelines print none), body (the printed sub-items in order; a
// sub-item the guidelines print with its own enumerator starts with '• '). '{D}' is a closed slot (the guidelines' "####"
// months). The guidelines' "(Explanation: ...)" and "(Note: ...)" paragraphs are instructions to insurers, not policy text, so
// they are in no body. Excl02 ends in an insurer list, which is open text: it is marked openList and never matches.

const ENTRIES = {
  '01': {
    name: 'Exclusion Name: Pre-Existing Diseases',
    body: [
      '• Expenses related to the treatment of a pre-existing Disease (PED) and its direct complications shall be excluded until the expiry of {D} of continuous coverage after the date of inception of the first policy with insurer.',
      '• In case of enhancement of sum insured the exclusion shall apply afresh to the extent of sum insured increase.',
      '• If the Insured Person is continuously covered without any break as defined under the portability norms of the extant IRDAI (Health Insurance) Regulations, then waiting period for the same would be reduced to the extent of prior coverage.',
      '• Coverage under the policy after the expiry of {D} for any pre-existing disease is subject to the same being declared at the time of application and accepted by Insurer.',
    ],
  },
  '02': {
    name: 'Exclusion Name: Specified disease/procedure waiting period',
    openList: true,
    body: [
      '• Expenses related to the treatment of the listed Conditions, surgeries/treatments shall be excluded until the expiry of {D} of continuous coverage after the date of inception of the first policy with us. This exclusion shall not be applicable for claims arising due to an accident.',
      '• In case of enhancement of sum insured the exclusion shall apply afresh to the extent of sum insured increase.',
      '• If any of the specified disease/procedure falls under the waiting period specified for pre-Existing diseases, then the longer of the two waiting periods shall apply.',
      '• The waiting period for listed conditions shall apply even if contracted after the policy or declared and accepted without a specific exclusion.',
      '• If the Insured Person is continuously covered without any break as defined under the applicable norms on portability stipulated by IRDAI, then waiting period for the same would be reduced to the extent of prior coverage.',
      '• List of specific diseases/procedures',
    ],
  },
  '03': {
    name: '30-day waiting period',
    body: [
      '• Expenses related to the treatment of any illness within 30 days from the first policy commencement date shall be excluded except claims arising due to an accident, provided the same are covered.',
      '• This exclusion shall not, however, apply if the Insured Person has Continuous Coverage for more than twelve months.',
      '• The within referred waiting period is made applicable to the enhanced sum insured in the event of granting higher sum insured subsequently.',
    ],
  },
  '04': {
    name: 'Investigation & Evaluation',
    body: [
      '• Expenses related to any admission primarily for diagnostics and evaluation purposes only are excluded.',
      '• Any diagnostic expenses which are not related or not incidental to the current diagnosis and treatment are excluded.',
    ],
  },
  '05': {
    name: 'Exclusion Name: Rest Cure, rehabilitation and respite care',
    body: [
      '• Expenses related to any admission primarily for enforced bed rest and not for receiving treatment. This also includes:',
      '• Custodial care either at home or in a nursing facility for personal care such as help with activities of daily living such as bathing, dressing, moving around either by skilled nurses or assistant or non-skilled persons.',
      '• Any services for people who are terminally ill to address physical, social, emotional and spiritual needs.',
    ],
  },
  '06': {
    name: 'Obesity/ Weight Control',
    body: [
      'Expenses related to the surgical treatment of obesity that does not fulfil all the below conditions:',
      '• Surgery to be conducted is upon the advice of the Doctor',
      '• The surgery/Procedure conducted should be supported by clinical protocols',
      '• The member has to be 18 years of age or older and',
      '• Body Mass Index (BMI);',
      '• greater than or equal to 40 or',
      '• greater than or equal to 35 in conjunction with any of the following severe co-morbidities following failure of less invasive methods of weight loss:',
      '• Obesity-related cardiomyopathy',
      '• Coronary heart disease',
      '• Severe Sleep Apnea',
      '• Uncontrolled Type2 Diabetes',
    ],
  },
  '07': {
    name: 'Change-of-Gender treatments',
    body: ['Expenses related to any treatment, including surgical management, to change characteristics of the body to those of the opposite sex.'],
  },
  '08': {
    name: 'Cosmetic or plastic Surgery',
    body: ['Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured. For this to be considered a medical necessity, it must be certified by the attending Medical Practitioner.'],
  },
  '09': {
    name: 'Hazardous or Adventure sports',
    body: ['Expenses related to any treatment necessitated due to participation as a professional in hazardous or adventure sports, including but not limited to, para-jumping, rock climbing, mountaineering, rafting, motor racing, horse racing or scuba diving, hand gliding, sky diving, deep-sea diving.'],
  },
  10: {
    name: 'Breach of law',
    body: ['Expenses for treatment directly arising from or consequent upon any Insured Person committing or attempting to commit a breach of law with criminal intent.'],
  },
  11: {
    name: 'Excluded Providers',
    body: ['Expenses incurred towards treatment in any hospital or by any Medical Practitioner or any other provider specifically excluded by the Insurer and disclosed in its website / notified to the policyholders are not admissible. However, in case of life threatening situations following an accident, expenses up to the stage of stabilization are payable but not the complete claim.'],
  },
  12: { name: '', body: ['Treatment for, Alcoholism, drug or substance abuse or any addictive condition and consequences thereof.'] },
  13: { name: '', body: ['Treatments received in heath hydros, nature cure clinics, spas or similar establishments or private beds registered as a nursing home attached to such establishments or where admission is arranged wholly or partly for domestic reasons.'] },
  14: { name: '', body: ['Dietary supplements and substances that can be purchased without prescription, including but not limited to Vitamins, minerals and organic substances unless prescribed by a medical practitioner as part of hospitalization claim or day care procedure.'] },
  15: {
    name: 'Refractive Error',
    body: ['Expenses related to the treatment for correction of eye sight due to refractive error less than 7.5 dioptres.'],
  },
  16: {
    name: 'Unproven Treatments',
    body: ['Expenses related to any unproven treatment, services and supplies for or in connection with any treatment. Unproven treatments are treatments, procedures or supplies that lack significant medical documentation to support their effectiveness.'],
  },
  17: {
    name: 'Birth control, Sterility and Infertility',
    body: [
      'Expenses related to Birth Control, sterility and infertility. This includes:',
      '• Any type of contraception, sterilization',
      '• Assisted Reproduction services including artificial insemination and advanced reproductive technologies such as IVF, ZIFT, GIFT, ICSI',
      '• Gestational Surrogacy',
      '• Reversal of sterilization',
    ],
  },
  18: {
    name: 'Maternity',
    body: [
      '• Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalization) except ectopic pregnancy;',
      '• Expenses towards miscarriage (unless due to an accident) and lawful medical termination of pregnancy during the policy period.',
    ],
  },
};

const EXCLUSIONS_SOURCE = 'IRDAI/HLT/REG/CIR/177/09/2019';
const EXCLUSIONS_YEAR = 2019;
const LEGAL_REVIEW = 'FOR LEGAL REVIEW';

export const IRDAI_STANDARD_EXCLUSIONS = Object.freeze(Object.fromEntries(Object.entries(ENTRIES)
  .map(([code, entry]) => [String(code).padStart(2, '0'), Object.freeze({
    ...entry,
    body: Object.freeze([...entry.body]),
    source: EXCLUSIONS_SOURCE,
    year: EXCLUSIONS_YEAR,
    legalReview: LEGAL_REVIEW,
  })])));
