import {Component, Prop, h} from '@stencil/core'

@Component({tag: 'fixture-tile', shadow: false})
export class FixtureTile {
  @Prop() label: string = ''
  @Prop() price: number = 0

  render() {
    return (
      <article class="tile">
        <h3 class="tile__title">{this.label}</h3>
        <p class="tile__price">{this.price.toFixed(2)} EUR</p>
        <button class="tile__button" type="button">
          Add to cart
        </button>
      </article>
    )
  }
}
