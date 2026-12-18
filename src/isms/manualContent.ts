// ISMS context / leadership / planning records taken from the company's "ISMS Manual Policy V1.0" (clauses 4.1-4.3, 5.3, 6.2, 7.4).
// Deliberately excluded: names, phone numbers and e-mail addresses in the manual's stakeholder table (personal data) —
// roles are recorded here and owners are assigned inside the app.
export type CtxKind = 'scope' | 'internal_issue' | 'external_issue' | 'interested_party' | 'role' | 'objective' | 'communication';
export interface CtxRecord { kind: CtxKind; title: string; description: string; measure?: string; target?: string }

const M = 'ISMS Manual V1.0';
export const MANUAL_RECORDS: CtxRecord[] = [
  // 4.3 Scope
  { kind: 'scope', title: 'ISMS scope statement', description: `Book keeping, Taxes, Secretarial Compliance, Payroll, Incorporation Services. Covers the people, business processes, technologies and operations that support these services, including communications for cloud storage and cloud computing up to where the client links terminate, and monitoring of client networks where contractually agreed. (${M} §4.3)` },
  { kind: 'scope', title: 'Location in scope', description: `Chennai office, as per the address stated in ${M} §4.3. Implemented per the latest Statement of Applicability.` },
  { kind: 'scope', title: 'Properties of information protected', description: `Confidentiality, Integrity, Availability and Privacy (protection of customer PII stored and processed as part of business requirements). (${M} §4.3)` },
  { kind: 'scope', title: 'Exclusions', description: `All other business processes that have no dependency on, and do not support, the Urban Habitats ecosystem and services. (${M} §4.3)` },
  // 4.1 Internal issues
  { kind: 'internal_issue', title: 'Significant organisational changes', description: `Internal factor that may give rise to risk; considered in more detail in the risk assessment process. (${M} §4.1)` },
  { kind: 'internal_issue', title: 'Company financial performance', description: `Internal factor that may give rise to risk; considered in more detail in the risk assessment process. (${M} §4.1)` },
  // 4.1 External issues
  { kind: 'external_issue', title: 'Potential legislative or regulatory changes', description: `External factor creating uncertainty; considered in the risk assessment process. (${M} §4.1)` },
  { kind: 'external_issue', title: 'Potential global economic unrest', description: `External factor creating uncertainty; considered in the risk assessment process. (${M} §4.1)` },
  { kind: 'external_issue', title: 'Potential unrest in countries in which the organisation operates', description: `External factor creating uncertainty; considered in the risk assessment process. (${M} §4.1)` },
  { kind: 'external_issue', title: 'Economic factors - lack of customer demand', description: `External factor creating uncertainty; considered in the risk assessment process. (${M} §4.1)` },
  { kind: 'external_issue', title: 'Customer expectations', description: `External factor creating uncertainty; considered in the risk assessment process. (${M} §4.1)` },
  // 4.2 Interested parties and their requirements (legal / regulatory requirements are recorded here, under Regulatory Bodies)
  { kind: 'interested_party', title: 'Management', description: `Requirements: new product/service launches should meet customer demands; revenue stream must be maintained; organisation reputation must be protected. (${M} §4.2)` },
  { kind: 'interested_party', title: 'Customers', description: `Requirement: communicate clearly on expectations and business needs. (${M} §4.2)` },
  { kind: 'interested_party', title: 'Suppliers & vendors', description: `Requirement: the payment schedule must be kept up. (${M} §4.2)` },
  { kind: 'interested_party', title: 'Regulatory bodies', description: `Legal & regulatory requirements: filings with the Income Tax Department to be done on time; abide by all legal and regulatory requirements depending on the location of the office premises. (${M} §4.2)` },
  { kind: 'interested_party', title: 'Employees of the organisation', description: `Requirements: fulfilment of commitments, adherence to organisation policies, processes and guidelines, and seamless / uninterrupted operations. (${M} §4.2)` },
  // 5.3 Roles, responsibilities and authority
  { kind: 'role', title: 'Executive Board (EB)', description: `Establishes the information security policy; ensures objectives and plans are set; establishes roles and responsibilities; communicates the importance of conformity; provides resources; decides risk acceptance criteria and acceptable level of risk; ensures internal ISMS audits are conducted; conducts management reviews. (${M} §5.3)` },
  { kind: 'role', title: 'Information Security Forum (ISF / Infosec)', description: `Led by the CISO / CIO; has overall responsibility for managing the ISMS and reports to the Executive Board. Reviews and approves asset lists and the risk management plan; defines, maintains and monitors ISMS implementation; ensures specialised security advice and training is available; approves new information assets; responds to security incidents. (${M} §5.3)` },
  { kind: 'role', title: 'Management Review Forum (MRF)', description: `All department managers, led by the Executive Board. Reviews and approves the security policy; approves major security initiatives; reviews emerging threats; mandates periodic audits; performs management review of the ISMS. (${M} §5.3)` },
  { kind: 'role', title: 'CISO / CIO', description: `Single officer with overall responsibility for information security, reporting to the EB. Publishes standards, advice and guidance; monitors compliance and coordinates activities to meet security objectives; informs the CEO of incidents and threats and outstanding implementation issues; recommends policy and procedure updates. (${M} §5.3)` },
  { kind: 'role', title: 'Management Representative (MR)', description: `Plans, schedules and records internal ISMS audits (quarterly) and, with department heads, ensures non-conformances are closed. (${M} §9.2)` },
  { kind: 'role', title: 'System Administrator', description: `Monitors and measures controls (or delegates this), and analyses and evaluates the results, at least monthly. (${M} §9.1)` },
  // 6.2 Security objectives (security metrics)
  { kind: 'objective', title: 'Non-conformances identified during ISMS audit (per project or function, major and minor)', description: `Frequency: after every internal audit cycle. Source: consolidated IQA report. (${M} §6.2)`, measure: 'Number of non-conformances per audit', target: '≤ 3' },
  { kind: 'objective', title: 'Number of security incidents', description: `Frequency: quarterly. Source: tracker. Target as written in the manual. (${M} §6.2)`, measure: 'Security incidents per quarter', target: '2' },
  { kind: 'objective', title: 'IT help / support desk incident call resolution within SLAs', description: `Frequency: monthly. Source: Basecamp. (${M} §6.2)`, measure: '% of calls resolved within SLA', target: '≥ 90%' },
  { kind: 'objective', title: 'New employees / relevant stakeholders who received information security awareness training', description: `Frequency: annually. Source: training attendance sheet. (${M} §6.2)`, measure: '% of new joiners trained', target: '100%' },
  { kind: 'objective', title: 'Existing employees / relevant stakeholders who received security refresher awareness training', description: `Frequency: annually. Source: training attendance sheet. (${M} §6.2)`, measure: '% of existing staff given refresher training', target: '100%' },
  { kind: 'objective', title: 'Access review for privileged users', description: `Frequency: monthly. Source: tracker. (${M} §6.2)`, measure: '% of privileged users reviewed', target: '100%' },
  { kind: 'objective', title: 'Plan and conduct external VAPT', description: `Frequency: annually. Source: VAPT report. (${M} §6.2)`, measure: '% of planned VAPT conducted', target: '100%' },
  // 7.4 Communication
  { kind: 'communication', title: 'External natural disasters', description: `What: emergency procedures, measures, evacuation methods. When: immediately, followed by periodic appraisal. With whom: all affected employees, process owners, management. Who: Management Representative. How: process emergency contact numbers, SMS, email, public forums. (${M} §7.4)` },
  { kind: 'communication', title: 'Service outage', description: `What: reason for outage, expected uptime. When: at the time of incident occurrence. With whom: all service user groups. Who: Information Security Manager. How: internal employee portal, default banner on applications, email, SMS. (${M} §7.4)` },
  { kind: 'communication', title: 'Awareness communication', description: `What: information security objectives, do's and don'ts. When: at periodic intervals. With whom: all employees and vendors. Who: Information Security Officer. How: classroom training, email, posters. (${M} §7.4)` },
  { kind: 'communication', title: 'Major information security incident', description: `What: brief incident description, protection mechanism post-RCA and way forward. When: at incident occurrence and post-RCA. With whom: all service user groups. Who: Information Security Officer. How: email. (${M} §7.4)` },
];
