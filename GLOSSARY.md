# Simple Subagents

A parent Pi session delegates work to persistent child sessions, which can ask the parent for help without ending the current work.

## Language

**Generation**:
One numbered unit of work in a child session, starting with its initial task or a normal follow-up. It can span several **Runs** when the child pauses for help.

**Run**:
One stretch of child work within a **Generation**, started by its task or by a reply to an answerable help request.

**Help Candidate**:
The help request selected during a **Run** that has not yet settled. It is not answerable yet.

**Answerable Help Request**:
The question a **Generation** is waiting for the parent to answer after a **Run** settles for help. An unread report alone is not an answerable question.
