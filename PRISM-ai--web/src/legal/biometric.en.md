# Biometric Data Consent Notice

**Version 1.2.0, effective from 28 December 2026**

This notice asks you, as the parent or legal guardian, whether you consent to PRISM-AI processing your child's face data for two purposes: automated attendance, and estimating your child's engagement (attention and feelings) during lessons.

You can say **Yes** or **No**. Either choice is fine. **Refusing does not affect your child's right to attend school** — we will use a manual attendance method instead (the teacher calls each child's name).

---

## 1. Why we need your explicit consent

Malaysian law treats face data as **"sensitive personal data"** under the Personal Data Protection Act 2010, after the 2024 amendments [Act A1727, Section 3(c), in force 1 April 2025]. This means we cannot process it without your **explicit written consent** [PDPA Section 40].

Because your child is below 18 years old, only **you, the parent or legal guardian**, can give this consent — not the child [Contracts Act 1950, Section 11; PDPA Section 4 definition of "relevant person"].

## 2. What is "face data"

When your child is in front of the camera in the classroom, the AI does **not** save a photograph. Instead, it converts the image into a list of 512 numbers (a "face embedding") that describes the geometry of your child's face — like a unique fingerprint, but made of numbers.

These numbers are then compared to the embeddings of all enrolled pupils to identify your child.

**We do not keep the original photograph.** Only the list of numbers.

**During lessons, a camera in the classroom also estimates the feeling on your child's face.** While the camera is running, it looks at your child's face about every 10 seconds and notes one word for the feeling it sees (focused, happy, upset, or worried). For each look, we store a short record: which child it was, the feeling word, whether your child seemed attentive, a confidence number from the model, the time, and the name of the classroom. We never store a picture.

These feeling words are estimates. They can be wrong.

## 3. What we will do with it

If you consent, we will:

1. Capture your child's face once during registration (at the school office, in your presence if requested).
2. Generate the embedding from that capture.
3. Store the embedding in a server-side data file on the school's AI machine.
4. Use it to mark your child present during lessons in the classroom.
5. During lessons, estimate how engaged your child is, and keep a daily summary of it. Your child's teachers and the school administrator can see these estimates.

We will **not**:

- Use the face data for marketing.
- Share it with third parties (other than the cloud processor Supabase, who holds the database under contract).
- Use it to identify your child in any photo outside of attendance taking.
- Train AI models for commercial use.
- Use the feeling estimates for grades, for a behaviour record, or for any decision about your child.

## 4. How long we keep it

We will delete the embedding when **any** of these happens, whichever is earliest:

- Your child leaves the school (90-day grace period for re-enrollment).
- You withdraw consent.
- The end of the academic year (re-consent at start of new year).

When we delete, the numbers are removed from the data file on the school's AI machine.

**The feeling estimates are kept separately from your child's face data.** We keep them while your child is enrolled at the school. They are deleted when your child's record is removed from the school's system. You can also ask us to delete them earlier, at any time, using the contact points in Section 10.

## 5. Your right to withdraw

You can withdraw consent **at any time, for any reason, without explanation**. To withdraw:

- Open the Parent Portal.
- Find the "Biometric Consent" card for your child.
- Click "Withdraw" to open the consent screen, then record your decision there.

We will:

- Record your withdrawal at once. Feeling estimates for your child stop, and the change takes effect within about a minute.
- Block any new enrolment of your child's face.
- Remove your child's face data from the school's AI machine. The school's administrator does this by hand, so it does not happen automatically.

Until the administrator has removed the face data, the camera may still recognise your child during attendance taking. Your child can always be marked present by roll call. You can ask the school to remove the face data sooner, using the contact points in Section 10.

You can check the withdrawal status in the Parent Portal at any time. If the face data has not been removed, please remind the school using the contact points in Section 10.

There is **no penalty** to your child or to you for withdrawing.

## 6. Your right to refuse from the start

You can choose **"No"** below. If you do:

- We will not capture or store any face data for your child, and we will not record any feeling estimates for your child.
- Your child will be marked present using manual attendance (the teacher calls each pupil's name).
- This will **not** affect your child's grades, behaviour record, school standing, or any other matter.

You can change your mind later (in either direction) at any time through the Parent Portal.

## 7. Security

The embedding is:

- A list of numbers, never a photograph.
- Transmitted over an encrypted connection (HTTPS).
- Stored in a server-side data file on the school's AI machine, not in the school's database.
- Accessible only to administrators of the system.

Administrative actions (enrolment, removal, AI start and stop, attendance marks, and user changes) are recorded in an audit log. Routine reads of the data are not individually logged.

We follow the PDPA Personal Data Protection Standard 2015 (security, retention, integrity).

## 8. If something goes wrong

If your child's data is ever accidentally exposed (e.g., a database breach), we will:

- Notify the Personal Data Protection Commissioner within **72 hours**.
- Notify you, in writing, without unnecessary delay.
- Explain what happened, what data was affected, and what we are doing.

See Section 11 of our [Privacy Policy](/privacy) for the full breach protocol.

## 9. Your other rights

You have the right to:

- **Ask** what data we hold about your child [PDPA Section 30].
- **Correct** any mistakes [Section 34].
- **Withdraw** consent (Section 5 above).
- **Receive** the data in a machine-readable format and ask us to send it elsewhere (PDPA portability right under the 2024 amendments).
- **Complain** to the Department of Personal Data Protection at https://www.pdp.gov.my/ if you are unhappy with how we have handled this.

## 10. Contact

For any questions about this Notice:

- **Data Protection Officer**: Director of PRISM-AI, forprojectdump@gmail.com
- **School Office**: Write to your child's teacher through the Contact Teacher card of the Parent Portal; the school's address and phone are published there once the school office confirms them.

For independent complaints:

- **Department of Personal Data Protection (JPDP)**: https://www.pdp.gov.my/
- **Online complaint form**: https://aduan.pdp.gov.my/

---

**If you said Yes to an earlier version of this Notice, please read it again and give a new answer.** What has changed depends on the version you answered:

- **Version 1.0.0** covered attendance only. Estimating your child's engagement (attention and feelings) during lessons is a new use of your child's face data.
- **Version 1.1.0** already covered attendance and engagement. The list of feeling words has changed: there were ten, and now there are four (focused, happy, upset, or worried).

Until you answer, camera attendance continues for your child on your earlier Yes, but we pause the recording of feeling and attention readings for your child. If you answer Yes, recording starts or resumes. If you answer No, the steps in Section 5 apply.

## Your decision

> Please choose one option below.

**○ Yes, I consent.** I am the parent or legal guardian of the named child. I have read and understood this Notice. I give PRISM-AI explicit consent to capture, store, and use my child's face data for automated attendance, and to estimate my child's engagement (attention and feelings) during lessons, as described above. I understand I can withdraw this consent at any time.

**○ No, I do not consent.** Please mark my child's attendance manually (teacher calls names). No feeling estimates are to be recorded for my child. My child's right to attend school is not affected. I understand I can change this decision later.

---

*A Bahasa Malaysia version of this Notice is available [here](/biometric-consent?lang=bm).*
