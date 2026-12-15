export const dotenvFile = [
  "# local settings",
  "COLOR=blue#green",
  "export EMPTY = # comment",
  'MULTI="one',
  "  INNER=value",
  '#three" # comment',
  "SINGLE='one\\n",
  "two#three'",
  "BACKTICK=`#raw`",
  'ESCAPED="a\\n\\r\\t\\"b\\\\n\\q"',
  "DUP=first",
  "DUP=$COLOR=last  # comment",
].join("\r\n");

export const dotenvValues = {
  COLOR: "blue",
  EMPTY: "",
  MULTI: "one\n  INNER=value\n#three",
  SINGLE: "one\\n\ntwo#three",
  BACKTICK: "#raw",
  ESCAPED: 'a\n\r\t"b\\n\\q',
  DUP: "$COLOR=last",
};

export const invalidAssignments = [
  "private-text",
  'BAD#KEY="private-text\nINNER=private-text\nend"',
  'BAD-NAME="private-text\nINNER=private-text\nend"',
  'BAD="private-text" unexpected',
  'BAD="private-text\nINNER=private-text',
  "BAD=private-text\0",
];
