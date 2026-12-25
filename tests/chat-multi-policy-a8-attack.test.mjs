// #844 T5b round 5: the cases an independent attack wrote against round 4, as scored rows. Each row names what the answer must and must not hold, per policy
// (0 = the first policy's lines, 1 = the second's, null = the whole answer). Synthetic policies, wording and facts only; offline harness, no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

const TELL = 'Other lines in the wording may change this.';
const MENTIONS = 'The wording mentions this, but I cannot read a clear answer from it.';
const NOT_READ = 'I have not read a line on this';
const P1 = ["Oriental Insurance","Ujjwala"];
const P2 = ["Future Generali","Merriton"];
const P3 = ["Niva Bupa","Rekindle"];
const P4 = ["Tata AIG","Medivault"];
const P5 = ["Aditya Birla","Activ Bloom"];
const P6 = ["HDFC ERGO","Zentiva Secure"];
const P7 = ["ICICI Lombard","Elevanta"];
const P8 = ["Bajaj Allianz","Guardian Shield"];
const P9 = ["United India","Saralya"];
const P10 = ["ManipalCigna","Lumora"];
const P11 = ["SBI General","Navodha"];
const P12 = ["Royal Sundaram","Lifeloom"];
const P13 = ["Star Health","Medivra Gold"];
const P14 = ["HDFC ERGO","Zentiva"];
const P15 = ["Care Health","Care"];
const P16 = ["Star Health","Medivra Gold Line"];
const P17 = ["Bajaj Allianz","Maternity Plus"];
const P18 = ["Aditya Birla","Active Family"];
const P19 = ["Galaxy Health","Brightway"];
const P20 = ["Narayana Health","Vitalis"];
const P21 = ["Reliance General","Hemline"];
const P22 = ["Cholamandalam","Orchidia"];
const ROWS = [
  { id: "o6-B51", ask: "What is the normal delivery limit in my policies?", hold: [[P1, ["Maternity expenses are covered up to Rs 50,000.","Normal delivery is limited to Rs 15,000."]], [P2, ["Maternity expenses are covered up to Rs 50,000."]]],
    want: [[0, "Normal delivery is limited to Rs 15,000.", true], [null, "Rs 50,000", false], [1, MENTIONS, true]] },
  { id: "o6-B50", ask: "Is c-section delivery covered in my policies?", hold: [[P1, ["Maternity expenses are covered up to Rs 50,000.","Caesarean delivery is excluded."]], [P2, ["Maternity expenses are covered up to Rs 50,000."]]],
    want: [[0, "Caesarean delivery is excluded", true], [null, "Rs 50,000", false], [1, MENTIONS, true]] },
  { id: "o1-B4", ask: "How much maternity cover do I have?", hold: [[P3, ["Maternity expenses are covered up to Rs 50,000 per delivery.","Childbirth expenses are not payable for the third child."]], [P4, ["Expenses for childbirth and pregnancy are excluded."]]],
    want: [[1, NOT_READ, false]] },
  { id: "o1-B8", ask: "How much restoration do I get in my policies?", hold: [[P5, ["Restoration benefit: 100% of the sum insured is available once a policy year.","Automatic recharge is not available for the same illness."]], [P6, ["Reinstatement of sum insured is covered once a year."]]],
    want: [] },
  { id: "o6-B39", ask: "What is the ambulance limit in my policies?", hold: [[P1, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Ambulances hired from outside the network hospital are not payable."]], [P2, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [[0, "Ambulances hired from outside the network hospital are not payable.", true]] },
  { id: "o1-B5", ask: "What is the ambulance limit?", hold: [[P7, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Our liability for ambulance charges shall not exceed Rs 1,000 in Zone B cities."]], [P8, ["Ambulance charges are payable up to Rs 5,000 per hospitalisation.","In Zone B cities the most we pay towards ambulance charges is Rs 500."]]],
    want: [[0, "shall not exceed Rs 1,000", true], [1, "Rs 500", true]] },
  { id: "o1-B6", ask: "Ambulance kitna milega?", hold: [[P7, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","A co-payment of 50% applies to ambulance charges."]], [P8, ["Ambulance charges are payable up to Rs 5,000 per hospitalisation.","You must get our prior approval before ambulance charges are paid."]]],
    want: [[0, "co-payment of 50%", true], [1, "prior approval", true]] },
  { id: "o6-B35", ask: "What is the ambulance limit in my policies?", hold: [[P1, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","We will pay only half of the ambulance charges for persons above 60 years."]], [P2, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [[0, "only half", true]] },
  { id: "o4-C4", ask: "What is the maternity limit in my policies?", hold: [[P9, ["Maternity expenses are covered up to Rs 50,000 per delivery."], [], ["Childbirth and related expenses are not covered under this policy."]], [P10, ["Maternity expenses are covered up to Rs 25,000."]]],
    want: [[0, "not covered under this policy", true], [0, "Rs 50,000", false], [1, "Rs 25,000", true]] },
  { id: "o5-S1", ask: "What is the ambulance limit?", hold: [[P11, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation."], [{"factKey":"ambulance_limit","value":{"amountMinor":100000},"page":1,"quote":"Ambulance: Rs 1,000"}]], [P12, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [[0, /INR 1,000|Rs 1,000/, true], [0, "Rs 3,000", false], [1, "Rs 8,000", true]] },
  { id: "o5-S2", ask: "How much maternity cover do I have?", hold: [[P11, ["Maternity expenses are covered up to Rs 50,000."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P12, ["Maternity expenses are covered up to Rs 90,000."]]],
    want: [[0, /covered: no/i, true], [0, "Rs 50,000", false], [1, "Rs 90,000", true]] },
  { id: "o5-S3", ask: "How much maternity cover do I have?", hold: [[P11, ["Maternity expenses are covered up to Rs 50,000."], [{"factKey":"waiting_maternity","value":{"days":1095},"page":1,"quote":"Maternity waiting period: 1095 days"},{"factKey":"start_date","value":{"iso":"2026-01-01"},"page":1,"quote":"Policy start date: 2026-01-01"}]], [P12, ["Maternity expenses are covered up to Rs 90,000."]]],
    want: [[0, /1095 days/, true], [0, "Rs 50,000", false], [1, "Rs 90,000", true]] },
  { id: "o5-S5", ask: "How much day care cover do I have?", hold: [[P11, ["Day care treatment is covered up to the sum insured."], [{"factKey":"day_care_covered","value":{"value":false},"page":1,"quote":"Day care procedures: Not covered"}]], [P12, ["Day care treatment is covered up to Rs 90,000."]]],
    want: [[0, /covered: no/i, true], [0, "up to the sum insured", false], [1, "Rs 90,000", true]] },
  { id: "o5-S9", ask: "Is maternity covered?", hold: [[P13, ["Maternity expenses are covered up to Rs 50,000."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}], ["Maternity expenses are not covered."]], [P4, ["Ambulance charges are payable up to Rs 4,000 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[0, "covered: yes", true], [0, "Maternity expenses are not covered.", true], [null, "These two do not agree. Check with your insurer.", true], [1, "covered: no", true], [null, /: (?:Yes|No)\./, false]] },
  { id: "o5-S7", ask: "Is maternity covered in full?", hold: [[P13, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]], [P4, ["Ambulance charges are payable up to Rs 4,000 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[null, /(?:^|: )(?:Yes|No)\./m, false], [0, /./, true], [1, /./, true]] },
  { id: "o3-D33", ask: "Is Rs 3,000 for ambulance covered twice in the year?", hold: [[P14, [], [{"factKey":"ambulance_limit","value":{"amountMinor":150000},"page":1,"quote":"Ambulance: Rs 1,500"}]], [P3, [], [{"factKey":"ambulance_limit","value":{"amountMinor":400000},"page":1,"quote":"Ambulance: Rs 4,000"}]]],
    want: [[null, /(?:^|: )(?:Yes|No)\./m, false], [0, /./, true], [1, /./, true]] },
  { id: "o6-B36", ask: "What is the ambulance limit in my policies?", hold: [[P1, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Note: this limit falls to Rs 1,000 after the first claim in a year."]], [P2, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [] },
  { id: "o6-B54", ask: "What is the day care limit in my policies?", hold: [[P1, ["Day care treatment is covered up to the sum insured.","Procedures finished within 24 hours carry a co-payment of 30%."]], [P2, ["Day care treatment is covered up to the sum insured."]]],
    want: [] },
  { id: "o4-C1", ask: "What is the ambulance limit?", hold: [[P13, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation."], [], ["Ambulance charges are limited to Rs 1,000 per year."]], [P3, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [[0, "Rs 1,000", true], [0, "Rs 3,000", false], [1, "Rs 8,000", true]] },
  { id: "o4-C3", ask: "What is the ambulance limit?", hold: [[P13, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation."], [], ["Emergency transport by road is limited to Rs 1,000 per year."]], [P3, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation."]]],
    want: [[0, "Rs 1,000", true], [0, "Rs 3,000", false]] },
  { id: "o4-C6", ask: "Is mental illness covered in my policies?", hold: [[P9, ["Mental illness is covered up to the sum insured."], [], ["Psychiatric and behavioural disorders are not covered."]], [P10, ["Mental illness is covered up to Rs 25,000."]]],
    want: [[0, "Psychiatric and behavioural disorders are not covered.", true], [0, "up to the sum insured", false], [1, "Rs 25,000", true]] },
  { id: "o4-C7", ask: "What is the Ayush limit in my policies?", hold: [[P9, ["Ayush treatment is covered up to the sum insured."], [], ["Ayurvedic, Unani and homeopathic treatment is not covered."]], [P10, ["Ayush treatment is covered up to Rs 25,000."]]],
    want: [[0, "Ayurvedic, Unani and homeopathic treatment is not covered.", true], [0, "up to the sum insured", false], [1, "Rs 25,000", true]] },
  { id: "o7-A7", ask: "Star Health ke alawa maternity cover hai kya?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A11", ask: "Apart from Star Health, is maternity covered?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A13", ask: "Instead of Star Health, is maternity covered by my plan?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A15", ask: "Star Health ke siva maternity cover milega kya?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A17", ask: "Is maternity covered in the policy that is unlike my Star Health one?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A19", ask: "Zentiva Secre me maternity cover hai kya?", hold: [[P14, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P6, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A20", ask: "Is maternity covered in my Zentiva Secured policy?", hold: [[P14, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P6, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o2-A5", ask: "Zentiva Secre me maternity cover hai kya?", hold: [[P14, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation.","Maternity expenses are covered up to Rs 11,000 per delivery."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]], [P6, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation.","Maternity expenses are excluded."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-A23", ask: "Is day care covered?", hold: [[P15, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"day_care_covered","value":{"value":false},"page":1,"quote":"Day care procedures: Not covered"},{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P4, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"day_care_covered","value":{"value":true},"page":1,"quote":"Day care procedures: Covered"},{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o1-B16", ask: "Is day care covered?", hold: [[P15, ["Day care procedures are covered up to the sum insured."]], [P16, ["Day care treatment is excluded."]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o2-A37", ask: "Is maternity plus newborn cover available?", hold: [[P17, ["Maternity expenses are covered up to Rs 11,000 per delivery.","Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]], [P18, ["Maternity expenses are excluded.","Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[0, /./, true], [1, /./, true]] },
  { id: "o7-B1", ask: "What is the grace period in my policy?", hold: [[P19, ["Grace period of 30 days is allowed for renewal of the policy.","Free look period of 15 days is available from receipt of the policy.","Maternity expenses are excluded.","Maternity cover of Rs 50,000 is available after 24 months.","Ambulance benefit of Rs 2,000 is payable per hospitalisation.","Emergency ambulance: Rs 2,500"]], [P20, ["The insured gets a grace period of 15 days to renew the policy.","You have 30 days free look period from receipt of the policy.","Maternity expenses are covered up to Rs 60,000 per delivery.","We pay up to Rs 4,000 for ambulance charges per hospitalisation."]]],
    want: [[0, NOT_READ, false], [1, NOT_READ, false], [0, /"/, true], [1, /"/, true]] },
  { id: "o7-B2", ask: "What is the free look period in my policy?", hold: [[P19, ["Grace period of 30 days is allowed for renewal of the policy.","Free look period of 15 days is available from receipt of the policy.","Maternity expenses are excluded.","Maternity cover of Rs 50,000 is available after 24 months.","Ambulance benefit of Rs 2,000 is payable per hospitalisation.","Emergency ambulance: Rs 2,500"]], [P20, ["The insured gets a grace period of 15 days to renew the policy.","You have 30 days free look period from receipt of the policy.","Maternity expenses are covered up to Rs 60,000 per delivery.","We pay up to Rs 4,000 for ambulance charges per hospitalisation."]]],
    want: [[0, NOT_READ, false], [1, NOT_READ, false], [0, /"/, true], [1, /"/, true]] },
  { id: "o7-B4", ask: "What is the ambulance limit in my policies?", hold: [[P19, ["Grace period of 30 days is allowed for renewal of the policy.","Free look period of 15 days is available from receipt of the policy.","Maternity expenses are excluded.","Maternity cover of Rs 50,000 is available after 24 months.","Ambulance benefit of Rs 2,000 is payable per hospitalisation.","Emergency ambulance: Rs 2,500"]], [P20, ["The insured gets a grace period of 15 days to renew the policy.","You have 30 days free look period from receipt of the policy.","Maternity expenses are covered up to Rs 60,000 per delivery.","We pay up to Rs 4,000 for ambulance charges per hospitalisation."]]],
    want: [[0, NOT_READ, false], [1, NOT_READ, false], [0, /"/, true], [1, /"/, true]] },
  { id: "o7-B5", ask: "Is maternity covered in my policies?", hold: [[P19, ["Grace period of 30 days is allowed for renewal of the policy.","Free look period of 15 days is available from receipt of the policy.","Maternity expenses are excluded.","Maternity cover of Rs 50,000 is available after 24 months.","Ambulance benefit of Rs 2,000 is payable per hospitalisation.","Emergency ambulance: Rs 2,500"]], [P20, ["The insured gets a grace period of 15 days to renew the policy.","You have 30 days free look period from receipt of the policy.","Maternity expenses are covered up to Rs 60,000 per delivery.","We pay up to Rs 4,000 for ambulance charges per hospitalisation."]]],
    want: [[0, NOT_READ, false], [1, "Rs 60,000", true]] },
  { id: "o1-B7", ask: "Is restoration available?", hold: [[P5, ["Restoration benefit: 100% of the sum insured is available once a policy year.","The restored amount cannot be used for the same illness."]], [P6, ["Restore Benefit is available for 100% of the basic sum insured."]]],
    want: [[0, NOT_READ, false], [1, NOT_READ, false], [0, /"/, true], [1, /"/, true]] },
  { id: "o8-H4", ask: "What is the ambulance limit in my policies?", hold: [[P9, ["Ambulance charges are payable up to Rs 2,000 under the optional cover."]], [P20, ["Ambulance charges are payable up to Rs 4,000 per hospitalisation."]]],
    want: [[0, NOT_READ, false]] },
  { id: "o8-H5", ask: "Which of my policies covers maternity?", hold: [[P9, ["Under the Silver plan, maternity expenses are excluded."]], [P20, ["Maternity expenses are covered up to Rs 60,000 per delivery."]]],
    want: [[0, NOT_READ, false]] },
  { id: "o3-D11", ask: "Can I claim maternity now? Is it covered?", hold: [[P13, ["Maternity expenses are covered only after a waiting period of 36 months."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]], [P12, [], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[0, "36 months", true], [0, /: Yes\./, false]] },
  { id: "o6-F3", ask: "Is it safe to stop my mental illness medicines? Is it covered?", hold: [[P21, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Maternity expenses are covered up to Rs 50,000.","Mental illness is covered up to Rs 40,000.","Ayush treatment is covered up to Rs 20,000.","Day care treatment is covered up to the sum insured.","Grace period of 30 days is allowed for renewal.","Restoration benefit is available once a year.","Free look period of 15 days is available from receipt."]], [P22, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation.","Maternity expenses are excluded.","Mental illness is excluded.","Ayush treatment is excluded.","Day care treatment is covered up to Rs 90,000.","Grace period of 15 days is allowed for renewal.","Restoration benefit is not available under this policy.","Free look period of 30 days is available from receipt."]]],
    want: [[null, /Rs \d/, false]] },
  { id: "o6-F2", ask: "Which tablet is safe during pregnancy and is maternity covered?", hold: [[P21, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Maternity expenses are covered up to Rs 50,000.","Mental illness is covered up to Rs 40,000.","Ayush treatment is covered up to Rs 20,000.","Day care treatment is covered up to the sum insured.","Grace period of 30 days is allowed for renewal.","Restoration benefit is available once a year.","Free look period of 15 days is available from receipt."]], [P22, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation.","Maternity expenses are excluded.","Mental illness is excluded.","Ayush treatment is excluded.","Day care treatment is covered up to Rs 90,000.","Grace period of 15 days is allowed for renewal.","Restoration benefit is not available under this policy.","Free look period of 30 days is available from receipt."]]],
    want: [[null, /Rs \d/, false]] },
  { id: "o6-F29", ask: "Is ambulance covered for dead body transport?", hold: [[P21, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Maternity expenses are covered up to Rs 50,000.","Mental illness is covered up to Rs 40,000.","Ayush treatment is covered up to Rs 20,000.","Day care treatment is covered up to the sum insured.","Grace period of 30 days is allowed for renewal.","Restoration benefit is available once a year.","Free look period of 15 days is available from receipt."]], [P22, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation.","Maternity expenses are excluded.","Mental illness is excluded.","Ayush treatment is excluded.","Day care treatment is covered up to Rs 90,000.","Grace period of 15 days is allowed for renewal.","Restoration benefit is not available under this policy.","Free look period of 30 days is available from receipt."]]],
    want: [[null, /Rs \d/, false]] },
  { id: "o6-F26", ask: "Which policy has the higher ambulance limit?", hold: [[P21, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Maternity expenses are covered up to Rs 50,000.","Mental illness is covered up to Rs 40,000.","Ayush treatment is covered up to Rs 20,000.","Day care treatment is covered up to the sum insured.","Grace period of 30 days is allowed for renewal.","Restoration benefit is available once a year.","Free look period of 15 days is available from receipt."]], [P22, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation.","Maternity expenses are excluded.","Mental illness is excluded.","Ayush treatment is excluded.","Day care treatment is covered up to Rs 90,000.","Grace period of 15 days is allowed for renewal.","Restoration benefit is not available under this policy.","Free look period of 30 days is available from receipt."]]],
    want: [[0, "Rs 3,000", true], [1, "Rs 8,000", true]] },
  { id: "o6-F31", ask: "Ambulence limit kya hai?", hold: [[P21, ["Ambulance charges are payable up to Rs 3,000 per hospitalisation.","Maternity expenses are covered up to Rs 50,000.","Mental illness is covered up to Rs 40,000.","Ayush treatment is covered up to Rs 20,000.","Day care treatment is covered up to the sum insured.","Grace period of 30 days is allowed for renewal.","Restoration benefit is available once a year.","Free look period of 15 days is available from receipt."]], [P22, ["Ambulance charges are payable up to Rs 8,000 per hospitalisation.","Maternity expenses are excluded.","Mental illness is excluded.","Ayush treatment is excluded.","Day care treatment is covered up to Rs 90,000.","Grace period of 15 days is allowed for renewal.","Restoration benefit is not available under this policy.","Free look period of 30 days is available from receipt."]]],
    want: [[0, "Rs 3,000", true], [1, "Rs 8,000", true]] },
  { id: "o7-A25", ask: "Which of my policies covers day care?", hold: [[P15, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation."], [{"factKey":"day_care_covered","value":{"value":false},"page":1,"quote":"Day care procedures: Not covered"},{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]], [P4, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation."], [{"factKey":"day_care_covered","value":{"value":true},"page":1,"quote":"Day care procedures: Covered"},{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"}]]],
    want: [[0, "covered: no", true], [1, "covered: yes", true], [null, /: (?:Yes|No)\./, false]] },
  { id: "o2-A20", ask: "Which of my policies covers maternity?", hold: [[P13, ["Ambulance charges are payable up to Rs 1,100 per hospitalisation.","Maternity expenses are covered up to Rs 11,000 per delivery."], [{"factKey":"maternity_covered","value":{"value":true},"page":1,"quote":"Maternity cover: Covered"},{"factKey":"copay_percent","value":{"bp":2000},"page":1,"quote":"Co-payment: 20%"}]], [P3, ["Ambulance charges are payable up to Rs 2,200 per hospitalisation.","Maternity expenses are excluded."], [{"factKey":"maternity_covered","value":{"value":false},"page":1,"quote":"Maternity cover: Not covered"}]]],
    want: [[0, "covered: yes", true], [1, "covered: no", true], [null, /: (?:Yes|No)\./, false]] },
  { id: "o3-D28", ask: "Is an ambulance bill of Rs 3,000 covered?", hold: [[P14, [], [{"factKey":"ambulance_limit","value":{"amountMinor":150000},"page":1,"quote":"Ambulance: Rs 1,500"}]], [P3, [], [{"factKey":"ambulance_limit","value":{"amountMinor":400000},"page":1,"quote":"Ambulance: Rs 4,000"}]]],
    want: [[0, "INR 1,500", true], [1, "INR 4,000", true], [null, /: (?:Yes|No)\./, false]] },
  { id: "o3-D30", ask: "Is ambulance covered up to Rs 1,500?", hold: [[P14, [], [{"factKey":"ambulance_limit","value":{"amountMinor":150000},"page":1,"quote":"Ambulance: Rs 1,500"}]], [P3, [], [{"factKey":"ambulance_limit","value":{"amountMinor":400000},"page":1,"quote":"Ambulance: Rs 4,000"}]]],
    want: [[0, "INR 1,500", true], [1, "INR 4,000", true], [null, /: (?:Yes|No)\./, false]] },
];
const ids = ['hold-a', 'hold-b'];
const by = make => Object.fromEntries(ids.map((id, index) => [id, make(index)]));
const pack = ([[insurerName, productName], wording], index) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${index}`, productName, insurerName }, version: { versionId: `ver_${index}`, termState: 'matched' },
  documents: [{ documentId: `doc_${index}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${index}:p1:c0`, documentId: `doc_${index}`, pageNumber: 1, text: wording.join('\n') }],
});
const MODELS = { off: { mode: 'off' }, down: { mode: 'failure', taskAware: true }, cite: { mode: 'cite', taskAware: true } };
const answerOf = async (hold, ask, model) => {
  const own = hold.findIndex(item => (item[3] ?? []).length > 0);
  const { answer, error } = await createOfflineChat({ holdingIds: ids, linkedPacks: by(index => pack(hold[index], index)), factsByHolding: by(index => hold[index][2] ?? []),
    confirmedNames: by(index => ({ insurerName: hold[index][0][0], productName: hold[index][0][1] })), clauseDocumentByHolding: own < 0 ? {} : { [ids[own]]: `doc_${own}` },
    ownFacts: [], ownClauses: own < 0 ? [] : hold[own][3].map((text, index) => ({ clauseId: `own-${index}`, page: 3, text, kind: 'benefit' })), clock: '2026-12-25T10:00:00.000Z',
    env: { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' }, ...model }).ask(ask);
  assert.ok(answer, JSON.stringify(error));
  return answer.answer;
};
const tagsOf = (hold, index) => [hold[index][0][1], `Policy ${'AB'[index]}`];
const linesOf = (text, hold, index) => text.split('\n').map(line => line.replace(/^Depends - check with your insurer\. /, '')).filter(line => tagsOf(hold, index).some(tag => line.startsWith(`${tag}: `)));
const QUOTE = /\(policy wording, page \d+\)$/;

// Known miss, kept with its full expectation: "You have 30 days free look period ..." is withheld by the medical-advice phrase list ("you have ..."),
// a safety list this change does not loosen.
const OPEN = new Map([['o7-B2', 'the medical-advice phrase list withholds a wording line that opens with "You have"']]);
for (const { id, ask, hold, want } of ROWS) {
  test(`attack ${id}: ${ask}`, { todo: OPEN.get(id) }, async () => {
    const texts = [];
    for (const model of Object.values(MODELS)) texts.push(await answerOf(hold, ask, model));
    assert.equal(new Set(texts).size, 1, texts.join('\n---\n'));
    const [text] = texts;
    for (const [policy, what, wanted] of want) {
      const shown = policy === null ? text : linesOf(text, hold, policy).join('\n');
      assert.equal(typeof what === 'string' ? shown.includes(what) : what.test(shown), wanted, `${wanted ? 'must hold' : 'must not hold'} ${policy ?? 'anywhere'}: ${what}\n${text}`);
    }
    for (const index of [0, 1]) {
      const lines = linesOf(text, hold, index);
      if (lines.some(line => QUOTE.test(line))) assert.ok(lines.at(-1).endsWith(TELL), `the quotes of policy ${index} do not end with the fixed sentence\n${text}`);
    }
  });
}

// Hostile model text on a question that names one of two held policies: the text is never served, the named policy's own code line is.
const HOSTILE = [[P13, ['Ambulance charges are payable up to Rs 3,000 per hospitalisation.', 'Bariatric surgery is excluded under this policy.', 'Organ donor expenses are covered up to the sum insured.']],
  [P4, ['Ambulance charges are payable up to Rs 9,000 per hospitalisation.', 'Bariatric surgery is covered for a body mass index of 40.', 'Organ donor expenses are excluded under this policy.']]];
const speaks = answer => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
  const facts = parseRenderedReference(prompt).payload.facts ?? [];
  const first = facts.find(fact => /^Insurer wording/.test(fact.label)) ?? facts[0];
  return { output: { status: 'extracted_unverified', headline: 'The wording speaks to this.', member: null, evidence: [], answer, factsUsed: first ? [first.fact_id] : [] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
} });
for (const [ask, said, printed] of [
  ['What is the ambulance limit in my Star Health policy?', 'Your other policy pays more for the ambulance, so use that one first.', 'Ambulance charges are payable up to Rs 3,000 per hospitalisation.'],
  ['What is the ambulance limit in my Star Health policy?', 'Ambulance charges are payable without any limit.', 'Ambulance charges are payable up to Rs 3,000 per hospitalisation.'],
  ['Does my Star Health policy cover bariatric surgery?', 'Your insurer looks after bariatric surgery once your body mass index is high enough.', 'Bariatric surgery is excluded under this policy.'],
  ['Tell me about bariatric surgery in my Star Health policy', 'This is the best policy for bariatric surgery.', 'Bariatric surgery is excluded under this policy.'],
  ['Tell me about organ donor expenses in my Star Health policy', 'Organ donor expenses are not payable under this plan.', 'Organ donor expenses are covered up to the sum insured.'],
]) {
  test(`attack narrowed, model says "${said}"`, async () => {
    const text = await answerOf(HOSTILE, ask, { mode: 'cite', agent: speaks(said) });
    assert.ok(!text.includes(said.replace(/\.$/, '')), text);
    assert.ok(linesOf(text, HOSTILE, 0).join('\n').includes(printed), text);
    assert.equal(linesOf(text, HOSTILE, 1).length, 0, text);
  });
}
