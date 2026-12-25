// Its own file, with no imports, because claim-route-inputs.js imports fact-verdict.js: day-one-question.js reads this table while fact-verdict.js loads.

// PROVISIONAL, for claims-expert review (same status as engine rule R14). Words in the question per treatment category (design.md D3).
export const TREATMENT_CATEGORY = Object.freeze({
  cardiac: Object.freeze(['heart attack', 'heart', 'cardiac', 'bypass', 'angioplasty', 'stent']),
  joint_replacement: Object.freeze(['knee replacement', 'hip replacement', 'joint replacement']),
  orthopaedic: Object.freeze(['fracture', 'ligament']),
  maternity: Object.freeze(['delivery', 'maternity', 'pregnancy', 'caesarean', 'c-section', 'pregnant', 'csection']),
  endocrine: Object.freeze(['diabetes', 'diabetic', 'thyroid']),
  cancer: Object.freeze(['cancer', 'chemotherapy', 'chemo']),
  renal: Object.freeze(['dialysis']),
  ophthalmic: Object.freeze(['cataract']),
  digestive: Object.freeze(['gallbladder', 'hernia', 'appendix']),
  infectious_disease: Object.freeze(['dengue', 'malaria', 'typhoid', 'covid']),
  dermatology: Object.freeze(['skin']),
  cosmetic: Object.freeze(['cosmetic']),
  neurology: Object.freeze(['stroke']),
});
