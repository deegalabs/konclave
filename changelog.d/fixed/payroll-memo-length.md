- **A memo too long to send is refused when the payment or payroll is proposed.** A shielded memo holds
  512 bytes. Through the coordinator, a longer one could be proposed and approved, and the payment failed
  only when it was built. The length is now checked at the proposal, and again before the coordinator
  builds a proposal stored earlier. No funds were at risk (#294).
