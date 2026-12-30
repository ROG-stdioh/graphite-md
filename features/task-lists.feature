Feature: Task lists
  A checklist is only a checklist if you can use it. The preview renders
  `- [ ]` as a real checkbox, and ticking one changes the file on disk rather
  than a copy of it held in the preview.

  Background:
    Given a markdown document:
      """
      ## Pre-flight

      - [x] Check compatibility
      - [x] Take a snapshot
      - [ ] Coordinator is on 2.x
      - [ ] 25% free disk
      """
    When the preview renders it

  Scenario: Markdown task syntax becomes real checkboxes
    Then the preview shows 4 task items

  Scenario: A ticked box is distinguishable from an open one
    Then the preview shows 4 task items
    Then 2 of them are ticked

  Scenario: Every checkbox knows the line it came from
    Then every task item knows which line of the file it came from
    And every checkbox can be toggled in the source file

  # The line a box reports is a line of the *file*. A comment spanning several
  # lines is the shape that broke it: when comments were stripped before
  # parsing, a stripped comment took its line breaks with it and shifted every
  # line below — so every box still reported a line, and every one of them
  # pointed at the wrong text. Comments now reach the parser intact, which is
  # the strongest form of the same guarantee, and this is what holds it.
  Scenario: A box still points at its own line past a multi-line comment
    Given a markdown document:
      """
      <!-- a note
           spanning three
           whole lines -->

      - [x] first
      - [ ] second
      """
    When the preview renders it
    Then the preview shows 2 task items
    And every checkbox can be toggled in the source file

  Scenario: A checklist nested inside another one is editable
    Given a markdown document:
      """
      - [ ] parent
        - [ ] child
      """
    When the preview renders it
    Then the preview shows 2 task items
    And every checkbox can be toggled in the source file

  # A checklist is not confined to a top-level list: markdown puts one inside a
  # blockquote just as happily, and the renderer has always drawn it. What was
  # missing was the other half — the host finding the box in the source line,
  # where the leading ">" defeated the match.
  Scenario Outline: A box is editable wherever the bullet sits
    Given a markdown document:
      """
      <line>
      """
    When the preview renders it
    Then the preview shows 1 task item
    And every checkbox can be toggled in the source file

    Examples:
      | line                    |
      | - [ ] plain             |
      | - [x] plain, ticked     |
      | * [ ] star bullet       |
      | + [ ] plus bullet       |
      | > - [ ] quoted          |
      | > - [x] quoted, ticked  |
      | > > - [ ] doubly quoted |
      | 1. [ ] numbered         |
      | 2) [x] numbered, ticked |
      | > 10. [ ] quoted number |
      | - 1. [ ] both at once   |

  # The bullet and its text do not have to share a line, and the box is with the
  # text. Taken from the bullet, the line held nothing to tick.
  Scenario: A box is editable when its bullet is on the line above
    Given a markdown document:
      """
      -
        [ ] a task that starts late
      """
    When the preview renders it
    Then the preview shows 1 task item
    And every checkbox can be toggled in the source file

  # What the box is drawn for is as much of the promise as what a click on it
  # does. None of these is a list item, so none has a line to write back to. Each
  # was drawn as a box all the same and given the line of the last list item
  # above it, which a click then changed. The list is in the document to be that
  # item, and its one box is what says the page still draws them.
  Scenario Outline: Brackets outside a list item are text
    Given a markdown document:
      """
      - [ ] pay rent

      <text>
      """
    When the preview renders it
    Then the preview shows 1 task item
    And every checkbox can be toggled in the source file
    And the preview shows the text "[ ] not a task"

    Examples:
      | text                 |
      | [ ] not a task       |
      | ## [ ] not a task    |
      | > [ ] not a task     |

  Scenario: Brackets in a table cell are text
    Given a markdown document:
      """
      - [ ] pay rent

      | paid   | who  |
      | ------ | ---- |
      | [ ] no | Asha |
      | [x] ok | Ravi |
      """
    When the preview renders it
    Then the preview shows 1 task item
    And the preview shows the text "[ ] no"
    And the preview shows the text "[x] ok"

  Scenario: Only the first paragraph of an item is a task
    Given a markdown document:
      """
      - [ ] the task

        [ ] a note about it
      """
    When the preview renders it
    Then the preview shows 1 task item
    And the preview shows the text "[ ] a note about it"

  Scenario: A plain list is left alone
    Given a markdown document:
      """
      - just a list item
      - and another
      """
    When the preview renders it
    Then the preview shows 0 task items
