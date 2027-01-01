/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, ViewChild } from '@angular/core'
import { firstBy } from 'thenby'

import { HostAppService, Platform, PartialProfile, ProfilesService, ProfileSettingsComponent, ProxifiedConfig, FullyDefined } from 'tabby-core'
import { LoginScriptsSettingsComponent } from 'tabby-terminal'
import { ForwardedPortConfig, SSHProfile } from 'tabby-ssh'

import { ETProfile } from '../api/interfaces'
import { ETProfilesService } from '../profiles'
import { resolveForwards } from '../session/options'

/** @hidden */
@Component({
    template: require('./etProfileSettings.component.pug'),
})
export class ETProfileSettingsComponent implements ProfileSettingsComponent<ETProfile, ETProfilesService> {
    Platform = Platform
    profile!: ProxifiedConfig<FullyDefined<ETProfile>>
    sshProfiles: PartialProfile<SSHProfile>[] = []
    @ViewChild('loginScriptsSettings') loginScriptsSettings: LoginScriptsSettingsComponent|null = null

    constructor (
        public hostApp: HostAppService,
        private profilesService: ProfilesService,
    ) { }

    async ngOnInit (): Promise<void> {
        // A hand-edited profile can hold anything here. The Ports tab is hidden
        // for as long as this is not a list, and adding to it would throw; and
        // it is drawn entry by entry, so that one entry that is not a forward
        // takes the whole tab down.
        const saved: unknown = this.profile.options.forwardedPorts
        const forwards = resolveForwards(saved)
        if (!Array.isArray(saved) || forwards.length !== saved.length) {
            this.profile.options.forwardedPorts = forwards
        }
        // Tabby's login editor binds to each entry and pushes new ones.
        // Keep incomplete scripts editable so the user can correct them.
        const scripts = this.profile.options.scripts
        if (!Array.isArray(scripts)) {
            this.profile.options.scripts = []
        } else {
            const editable = scripts.filter(s => s && typeof s === 'object' && !Array.isArray(s))
            if (editable.length !== scripts.length) {
                this.profile.options.scripts = editable
            }
        }
        this.sshProfiles = (await this.profilesService.getProfiles({ includeBuiltin: false }))
            .filter(x => x.type === 'ssh' && x !== this.profile)
        this.sshProfiles.sort(firstBy(x => this.getSSHProfileLabel(x)))
    }

    getSSHProfileLabel (p: PartialProfile<SSHProfile>): string {
        return p.group ? `${this.profilesService.resolveProfileGroupName(p.group)} / ${p.name}` : p.name
    }

    save (): void {
        this.loginScriptsSettings?.save()
    }

    onForwardAdded (fw: ForwardedPortConfig): void {
        this.profile.options.forwardedPorts.push(fw)
    }

    onForwardRemoved (fw: ForwardedPortConfig): void {
        this.profile.options.forwardedPorts = this.profile.options.forwardedPorts.filter(x => x !== fw)
    }
}
