// A stand-in for the `invariant` package, which React Native's resolver requires. It throws the message when the
// condition is false, as the package does.
module.exports = function invariant(condition, message) {
  if (!condition) throw new Error(message)
}
