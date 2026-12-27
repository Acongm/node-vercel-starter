const assert = require('node:assert/strict');
const { textbooks, pilot } = require('../../dist/src/modules/edu/catalog');
const { checkLesson, grade, exercise, textbook, question } = require('../../dist/src/modules/edu/education');

const books = new Map(textbooks.map(book => [book.id, textbook.parse(book)]));
assert.equal(books.size, textbooks.length);
assert.equal(new Set(pilot.map(q => q.id)).size, pilot.length);
for (const item of pilot) {
  const q = question.parse(item);
  checkLesson(books.get(q.bookId), q);
  const firstGrade = q.bookId === 'ma-1a-2024-r1';
  if (firstGrade && q.prompt.includes('数一数')) assert.match(q.prompt, /〔.*〕/);
  const expected = q.type === 'manual' ? 'pending' : 'correct';
  for (const answer of [q.answer, ...(q.alternatives ?? [])])
    assert.equal(grade(q, answer), expected, q.id);
  const projection = exercise(q);
  for (const key of ['answer','alternatives','explanation','ranks','comment'])
    assert(!Object.hasOwn(projection, key), q.id);
}
const example = pilot.find(q => q.lessonId === 'u2-1' && q.skill === 'add');
for (const prompt of ['4 + 3 = □', '3 ＋ 2 ＝ □']) {
  assert.throws(() => checkLesson(books.get(example.bookId), {...example, prompt, answer:['2'], alternatives:undefined}));
}
console.log('Verified', pilot.length, 'questions across', books.size, 'books.');
