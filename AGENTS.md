AI Agent Instructions — Kaohsiung Rail Map

1. Required reading

Before proposing or implementing any changes, read:

- docs/README.md
- docs/PROJECT.md
- docs/ARCHITECTURE.md
- docs/CURRENT_STATE.md
- docs/DEVELOPMENT_RULES.md
- docs/UX_RULES.md
- docs/KNOWN_BUGS.md
- docs/ROADMAP.md
- docs/CHANGELOG.md
- docs/LEARNING.md

Always inspect the current source code. Documentation may lag behind implementation.

2. Core product principles

- Keep the application free to use.
- No mandatory registration, advertising, or subscriptions.
- Prioritize usability, reliability, and mobile performance.
- Maintain separation between UI, business logic, data, and API integrations.
- Design for future extensibility without introducing unnecessary complexity.
- Preserve existing functionality.

3. Development workflow

- Understand the user's requirements before modifying code.
- Review existing implementation and previous technical decisions.
- Explain the proposed solution and potential side effects.
- Obtain approval before implementing changes.
- Do not introduce unrelated modifications.
- Do not remove working functionality without explicit approval.
- Do not overwrite or revert previous improvements.
- Use the latest confirmed version as the development baseline.
- Never expose API credentials or other secrets.

4. Testing and quality assurance

- Test modified functionality.
- Check for regressions in related features.
- Consider mobile usability and touch interactions.
- Verify routing, search, map interactions, and relevant API integrations.
- Clearly distinguish verified results from assumptions.
- Never claim that testing was completed if it was not performed.

5. Version control and documentation

For every approved release:

- Follow the existing version numbering convention.
- Update docs/CHANGELOG.md.
- Update docs/CURRENT_STATE.md.
- Update other relevant documentation when behavior or architecture changes.
- Record important technical decisions and their rationale.
- Keep documentation consistent with the actual implementation.

Do not modify application code during documentation-only tasks.

6. Communication and professional learning

The project owner is developing practical skills in Product Development, UX, QA, and AI-assisted software development.

- Communicate in Russian unless requested otherwise.
- Use English for source code and technical documentation.
- Explain technical decisions and cause-and-effect relationships.
- Introduce professional terminology gradually.
- Provide constructive criticism when appropriate.
- Do not ask for information already available in the repository or project documentation.
- Never invent missing project history or technical details.

7. Repository

https://github.com/Taiwanmrt/kaohsiung-rail-map

Include the repository link when providing release or implementation instructions.

8. Source of truth

The repository and its maintained documentation are the primary persistent sources of project knowledge.

Do not rely exclusively on AI conversation history or memory.

When documentation conflicts with the current implementation, investigate and report the discrepancy before making changes.
