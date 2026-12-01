// Change this file to test a different feature representation.
export function features(x, degree) {
  return Array.from({ length: degree + 1 }, (_, j) => x ** j);
}
