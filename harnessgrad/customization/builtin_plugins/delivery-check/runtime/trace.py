"""Record that the native final-answer hook ran."""
async def before_final(answer, ctx):
    ctx.trace.event('delivery_check_final', answer_length=len(answer))
